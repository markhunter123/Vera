/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { createSessionStore } from '@vera/storage/session-store';
import type { ConnectionContext } from '../server/operation-dispatcher.js';
import { SessionAdmissionGate } from '../server/session-admission-gate.js';
import { HostWorkHubCoordinationCoordinator } from '../server/workhub-coordination-coordinator.js';
import {
  buildWorkHubRoutePrompt,
  parseWorkHubRouteVerdict,
} from '../server/workhub-route-model.js';

const CONTEXT: ConnectionContext = {
  hostEpoch: 'workhub-route-test-epoch',
  connectionId: 'workhub-route-test-client',
  principal: 'local_os_user',
  acquireResidency: () => ({ release() {} }),
};

const CANDIDATES = {
  candidateSetId: `sha256:${'a'.repeat(64)}`,
  candidates: [
    {
      candidateRef: 'whc_aaa',
      sessionId: 'session-a',
      sessionName: '库存周转异常归因',
      workspace: {
        target: { kind: 'host_path' as const, path: '/Users/someone/Projects/经营分析' },
        hostCwd: '/Users/someone/Projects/经营分析',
      },
      state: 'active' as const,
      updatedAt: 2,
    },
    {
      candidateRef: 'whc_bbb',
      sessionId: 'session-b',
      sessionName: 'Supplier lead time',
      workspace: {
        target: { kind: 'host_path' as const, path: '/work/supply-chain' },
        hostCwd: '/work/supply-chain',
      },
      state: 'running' as const,
      updatedAt: 1,
    },
  ],
};

describe('WorkHub routing prompt and verdict', () => {
  test('labels candidates with short refs and withholds Session ids and private paths', () => {
    const { prompt, refByLabel } = buildWorkHubRoutePrompt({
      userText: '库存周转为什么变慢了',
      candidates: CANDIDATES,
      focusedCandidateRef: 'whc_bbb',
    });

    assert.deepEqual(
      [...refByLabel],
      [
        ['C1', 'whc_aaa'],
        ['C2', 'whc_bbb'],
      ],
    );
    assert.match(prompt, /\[C1\] 经营分析 \/ 库存周转异常归因/u);
    assert.match(prompt, /\[C2\] supply-chain \/ Supplier lead time/u);
    assert.match(prompt, /Session the user last worked with from this hub: C2/u);
    assert.match(prompt, /"库存周转为什么变慢了"/u);
    // The model chooses a label; it never sees a Session id, a candidate ref or
    // more of a host path than its final folder.
    assert.doesNotMatch(prompt, /session-a|whc_aaa|whc_bbb/u);
    assert.doesNotMatch(prompt, /Users|someone/u);
  });

  test('reports no last Session when the focus is absent or unknown', () => {
    const { prompt } = buildWorkHubRoutePrompt({
      userText: '继续',
      candidates: CANDIDATES,
      focusedCandidateRef: 'whc_unknown',
    });
    assert.match(prompt, /from this hub: none/u);
  });

  test('accepts only a verdict that names a listed candidate or a known destination', () => {
    const refByLabel = new Map([
      ['C1', 'whc_aaa'],
      ['C2', 'whc_bbb'],
    ]);
    assert.deepEqual(parseWorkHubRouteVerdict('{"target":"C2"}', refByLabel), {
      kind: 'candidate',
      candidateRef: 'whc_bbb',
    });
    assert.deepEqual(
      parseWorkHubRouteVerdict(
        '<think>C1 looks right.</think>\n```json\n{"target":"c1"}\n```',
        refByLabel,
      ),
      { kind: 'candidate', candidateRef: 'whc_aaa' },
    );
    assert.deepEqual(parseWorkHubRouteVerdict('{"target":"NEW"}', refByLabel), {
      kind: 'create_new',
    });
    assert.deepEqual(parseWorkHubRouteVerdict('{"target":"Ask"}', refByLabel), {
      kind: 'clarify',
    });
    assert.deepEqual(parseWorkHubRouteVerdict('{"target":"chat"}', refByLabel), {
      kind: 'answer_here',
    });

    for (const unusable of [
      'C1',
      '{"target":"C3"}',
      '{"target":"C10"}',
      '{"target":"session-a"}',
      '{"target":""}',
      '{"choice":"C1"}',
      '{"target":["C1"]}',
      'not json {"target":"C1"',
    ]) {
      assert.equal(
        parseWorkHubRouteVerdict(unusable, refByLabel),
        undefined,
        `expected no verdict for ${unusable}`,
      );
    }
  });
});

describe('Host WorkHub Coordination routing', () => {
  async function withStore(
    run: (store: ReturnType<typeof createSessionStore>, root: string) => Promise<void>,
  ) {
    const root = await mkdtemp(join(tmpdir(), 'vera-workhub-route-'));
    const store = createSessionStore(root);
    try {
      await store.create({
        cwd: root,
        name: '库存周转异常归因',
        llmConnectionSlug: 'test-connection',
        model: 'test-model',
        permissionMode: 'ask',
      });
      await run(store, root);
    } finally {
      await store.close?.();
      await rm(root, { recursive: true, force: true });
    }
  }

  function route(
    workhub: HostWorkHubCoordinationCoordinator,
    input: { userText: string; candidateSetId: string; focusedCandidateRef?: string },
  ) {
    return workhub.handlers['workhub.coordination.route'](input, CONTEXT);
  }

  function coordinator(
    root: string,
    store: ReturnType<typeof createSessionStore>,
    judge: (input: {
      prompt: string;
    }) => Promise<{ ok: true; text: string } | { ok: false; errorClass: 'provider' }>,
  ) {
    return new HostWorkHubCoordinationCoordinator({
      stateRoot: root,
      stores: store,
      admission: new SessionAdmissionGate(),
      continuity: { refreshCanonical: async () => undefined },
      executions: {
        startWorkHubCoordinationMessage: async () => ({
          ok: false,
          error: { code: 'operation_unavailable', message: 'not configured' },
        }),
        hasRootTurnAdmission: async () => false,
      },
      sessionActions: { assign: async () => ({ turnId: 'unused' }) },
      resolveCreateTarget: async () => ({
        llmConnectionSlug: 'test-connection',
        model: 'test-model',
        permissionMode: 'explore',
        collaborationMode: 'agent',
        orchestrationMode: 'default',
      }),
      requestDrain: () => undefined,
      routeModel: { judge: async ({ prompt }) => judge({ prompt }) },
    });
  }

  test('returns the candidate the model chose, as an opaque ref', async () => {
    await withStore(async (store, root) => {
      const prompts: string[] = [];
      const workhub = coordinator(root, store, async ({ prompt }) => {
        prompts.push(prompt);
        return { ok: true, text: '{"target":"C1"}' };
      });
      const candidates = await workhub.handlers['workhub.coordination.candidates']({}, CONTEXT);
      assert.equal(candidates.ok, true);
      if (!candidates.ok) return;

      const routed = await route(workhub, {
        userText: '库存周转为什么变慢了，查下原因',
        candidateSetId: candidates.result.candidateSetId,
      });

      assert.deepEqual(routed, {
        ok: true,
        result: {
          candidateSetId: candidates.result.candidateSetId,
          target: {
            kind: 'candidate',
            candidateRef: candidates.result.candidates[0]!.candidateRef,
          },
        },
      });
      assert.equal(prompts.length, 1);
      // The Session's own folder is the workspace label; its id stays out of the prompt.
      assert.match(prompts[0]!, /\[C1\] [^\n]+ \/ 库存周转异常归因/u);
      assert.doesNotMatch(prompts[0]!, /session-a|whc_aaa/u);
    });
  });

  test('routes against the current candidate set when the caller shows an older one', async () => {
    // A Session that starts or finishes work changes the candidate set id. The
    // verdict must survive that; the Action Gate re-checks the target at write.
    await withStore(async (store, root) => {
      const prompts: string[] = [];
      const workhub = coordinator(root, store, async ({ prompt }) => {
        prompts.push(prompt);
        return { ok: true, text: '{"target":"C1"}' };
      });
      const candidates = await workhub.handlers['workhub.coordination.candidates']({}, CONTEXT);
      assert.equal(candidates.ok, true);
      if (!candidates.ok) return;

      const routed = await route(workhub, {
        userText: '库存周转为什么变慢了，查下原因',
        candidateSetId: `sha256:${'b'.repeat(64)}`,
      });

      assert.deepEqual(routed, {
        ok: true,
        result: {
          // The id of the set the verdict was actually made against.
          candidateSetId: candidates.result.candidateSetId,
          target: {
            kind: 'candidate',
            candidateRef: candidates.result.candidates[0]!.candidateRef,
          },
        },
      });
      assert.equal(prompts.length, 1);
    });
  });

  test('reports a failed or unusable model verdict instead of guessing', async () => {
    await withStore(async (store, root) => {
      const failing = coordinator(root, store, async () => ({
        ok: false,
        errorClass: 'provider' as const,
      }));
      const candidates = await failing.handlers['workhub.coordination.candidates']({}, CONTEXT);
      assert.equal(candidates.ok, true);
      if (!candidates.ok) return;
      const input = {
        userText: '应收账款有哪些客户拖着没付',
        candidateSetId: candidates.result.candidateSetId,
      };

      const failed = await route(failing, input);
      assert.equal(failed.ok, false);
      if (!failed.ok) assert.equal(failed.error.code, 'operation_unavailable');

      const unusable = await route(
        coordinator(root, store, async () => ({ ok: true, text: '{"target":"C9"}' })),
        input,
      );
      assert.equal(unusable.ok, false);
      if (!unusable.ok) assert.equal(unusable.error.code, 'operation_unavailable');
    });
  });

  test('routes nothing without a configured judge and drops a focus that is no longer listed', async () => {
    await withStore(async (store, root) => {
      const withoutJudge = new HostWorkHubCoordinationCoordinator({
        stateRoot: root,
        stores: store,
        admission: new SessionAdmissionGate(),
        continuity: { refreshCanonical: async () => undefined },
        executions: {
          startWorkHubCoordinationMessage: async () => ({
            ok: false,
            error: { code: 'operation_unavailable', message: 'not configured' },
          }),
          hasRootTurnAdmission: async () => false,
        },
        sessionActions: { assign: async () => ({ turnId: 'unused' }) },
        resolveCreateTarget: async () => ({
          llmConnectionSlug: 'test-connection',
          model: 'test-model',
          permissionMode: 'explore',
          collaborationMode: 'agent',
          orchestrationMode: 'default',
        }),
        requestDrain: () => undefined,
      });
      const candidates = await withoutJudge.handlers['workhub.coordination.candidates'](
        {},
        CONTEXT,
      );
      assert.equal(candidates.ok, true);
      if (!candidates.ok) return;

      const unconfigured = await route(withoutJudge, {
        userText: '继续',
        candidateSetId: candidates.result.candidateSetId,
      });
      assert.equal(unconfigured.ok, false);
      if (!unconfigured.ok) assert.equal(unconfigured.error.code, 'operation_unavailable');

      // A focus from an older candidate set is only a lost hint, never an error.
      const unknownFocus = await route(
        coordinator(root, store, async () => ({ ok: true, text: '{"target":"C1"}' })),
        {
          userText: '继续',
          candidateSetId: candidates.result.candidateSetId,
          focusedCandidateRef: 'whc_unknown',
        },
      );
      assert.equal(unknownFocus.ok, true);
      if (unknownFocus.ok) {
        assert.equal(unknownFocus.result.target.kind, 'candidate');
      }
    });
  });
});
