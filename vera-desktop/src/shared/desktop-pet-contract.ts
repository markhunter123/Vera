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

/**
 * Wire contract for the external desktop pet (克劳德大小姐 / Claude-girl).
 * Shared by the desktop main process, the preload bridge, and the renderer
 * settings surface. State names mirror the pet's own hook classifier
 * (hooks/hook.js → main.js classify()); Vera maps companion activity onto
 * them and never invents new ones.
 */

export type DesktopPetBridgeState =
  | 'thinking'
  | 'working'
  | 'error'
  | 'needs-you'
  | 'done'
  | 'idle';

export interface DesktopPetStatus {
  readonly enabled: boolean;
  /** Our own child is alive, or an externally started pet answers /ping. */
  readonly running: boolean;
  /** A pet is reachable but was not spawned by this module. */
  readonly external: boolean;
  /** Resolved pet folder, or null when no known install exists. */
  readonly dir: string | null;
}

export type DesktopPetNotifyResult = { readonly ok: true } | { readonly ok: false };
