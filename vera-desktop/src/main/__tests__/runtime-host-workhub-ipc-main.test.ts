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
import test from 'node:test';
import { RuntimeHostOperationError } from '@vera/runtime-host/client';
import { registerRuntimeHostWorkHubIpc } from '../runtime-host-workhub-ipc-main.js';

test('projects WorkHub coordination resolution through its dedicated IPC domain', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let resolveCalls = 0;
  const answers: unknown[] = [];
  const records: unknown[] = [];
  const actions: unknown[] = [];
  const changes: unknown[] = [];
  const createdSessionId = 'runtime-created-session';
  registerRuntimeHostWorkHubIpc(
    {
      resolveWorkHubCoordinationSession: async () => {
        resolveCalls += 1;
        return { sessionId: 'vera_workhub_coordination' };
      },
      answerWorkHubCoordination: async (input: { turnId: string; text: string }) => {
        answers.push(input);
        return { turnId: input.turnId };
      },
      recordWorkHubCoordination: async (input: {
        turnId: string;
        userText: string;
        assistantText: string;
      }) => {
        records.push(input);
        return { turnId: input.turnId };
      },
      listWorkHubCoordinationCandidates: async () => ({
        candidateSetId: `sha256:${'a'.repeat(64)}`,
        candidates: [],
      }),
      actWorkHubCoordination: async (input: unknown) => {
        actions.push(input);
        return {
          disposition: 'create_new',
          targetSessionId: createdSessionId,
          targetTurnId: 'created-turn',
        };
      },
    } as never,
    {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler);
      },
    } as never,
    {
      resolveCreateProject: async () => ({
        kind: 'host_path',
        path: '/tmp/workhub-project',
      }),
      emitSessionsChanged: (reason, sessionId) => changes.push({ reason, sessionId }),
    },
  );

  const handler = handlers.get('workhub:resolveCoordinationSession');
  assert.ok(handler);
  assert.deepEqual(await handler({}), { sessionId: 'vera_workhub_coordination' });
  assert.equal(resolveCalls, 1);
  assert.deepEqual(
    await handlers.get('workhub:answer')?.({}, { turnId: 'answer', text: 'Question' }),
    { turnId: 'answer' },
  );
  assert.deepEqual(
    await handlers.get('workhub:record')?.({}, {
      turnId: 'record',
      userText: 'Request',
      assistantText: 'Summary',
    }),
    { turnId: 'record' },
  );
  assert.deepEqual(answers, [{ turnId: 'answer', text: 'Question' }]);
  assert.deepEqual(records, [{
    turnId: 'record',
    userText: 'Request',
    assistantText: 'Summary',
  }]);
  assert.deepEqual(await handlers.get('workhub:candidates')?.({}), {
    candidateSetId: `sha256:${'a'.repeat(64)}`,
    candidates: [],
  });
  assert.deepEqual(
    await handlers.get('workhub:act')?.({}, {
      actionId: 'create-action',
      userText: 'Start accessibility review',
      proposal: { disposition: 'create_new', title: 'Accessibility review' },
      create: {
        sessionId: 'renderer-invented',
        workspace: { kind: 'host_path', path: '/renderer-path' },
      },
    }),
    {
      ok: true,
      result: {
        disposition: 'create_new',
        targetSessionId: createdSessionId,
        targetTurnId: 'created-turn',
      },
    },
  );
  assert.deepEqual(actions, [{
    actionId: 'create-action',
    userText: 'Start accessibility review',
    proposal: { disposition: 'create_new', title: 'Accessibility review' },
    create: {
      workspace: { kind: 'host_path', path: '/tmp/workhub-project' },
    },
  }]);
  assert.deepEqual(changes, [{ reason: 'created', sessionId: createdSessionId }]);
});

test('serializes typed WorkHub action failures across Electron IPC', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerRuntimeHostWorkHubIpc(
    {
      actWorkHubCoordination: async () => {
        throw new RuntimeHostOperationError(
          'workhub.coordination.act',
          'operation_conflict',
          'WorkHub action is permanently abandoned',
        );
      },
    } as never,
    {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler);
      },
    } as never,
    {
      resolveCreateProject: async () => ({ kind: 'host_path', path: '/workspace' }),
      emitSessionsChanged: () => undefined,
    },
  );

  assert.deepEqual(
    await handlers.get('workhub:act')?.({}, {
      actionId: 'abandoned-action',
      userText: 'Continue payment work',
      candidateSetId: `sha256:${'a'.repeat(64)}`,
      proposal: { disposition: 'delegate_existing', candidateRef: 'candidate' },
    }),
    {
      ok: false,
      error: {
        code: 'operation_conflict',
        message: 'WorkHub action is permanently abandoned',
      },
    },
  );
});

test('returns a routing verdict, and an unusable one, without rejecting', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const routed: unknown[] = [];
  let failWith: RuntimeHostOperationError | undefined;
  const candidateSetId = `sha256:${'c'.repeat(64)}`;
  const client = {
    routeWorkHubCoordination: async (input: unknown) => {
      routed.push(input);
      if (failWith) throw failWith;
      // The real Host client returns the bare result of a successful operation;
      // the `ok` envelope is this layer's job, and the renderer depends on it.
      return { candidateSetId, target: { kind: 'create_new' as const } };
    },
  };
  registerRuntimeHostWorkHubIpc(
    client as never,
    {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(channel, handler);
      },
    } as never,
    {
      resolveCreateProject: async () => ({ kind: 'host_path', path: '/tmp/workhub-project' }),
      emitSessionsChanged: () => undefined,
    },
  );
  const handler = handlers.get('workhub:route');
  assert.ok(handler);
  const input = { userText: '查一下研发部门的加班时长', candidateSetId };

  assert.deepEqual(await handler({}, input), {
    ok: true,
    result: { candidateSetId, target: { kind: 'create_new' } },
  });
  assert.deepEqual(routed, [input]);

  // A drained Host or a failed model call keeps the renderer on its own routing
  // decision instead of surfacing an error to the person typing.
  failWith = new RuntimeHostOperationError(
    'workhub.coordination.route',
    'host_draining',
    'Runtime Host is draining',
  );
  assert.deepEqual(await handler({}, input), {
    ok: false,
    error: { code: 'host_draining', message: 'Runtime Host is draining' },
  });
});
