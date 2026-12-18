// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as vscode from "vscode";

export const enum RefType {
  Head,
  RemoteHead,
  Tag
}

export interface Ref {
  readonly type: RefType;
  readonly name?: string;
  readonly commit?: string;
  readonly remote?: string;
}

export interface RepositoryState {
  readonly HEAD: Ref | undefined;
  readonly refs: Ref[];
  // The worktree's pending changes, as the Git extension caches them: a
  // non-empty list of any kind is a local state Git cannot reproduce.
  readonly workingTreeChanges?: readonly { readonly uri: vscode.Uri }[];
  readonly indexChanges?: readonly { readonly uri: vscode.Uri }[];
  readonly untrackedChanges?: readonly { readonly uri: vscode.Uri }[];
}

export interface Repository {
  readonly state: RepositoryState;
  getCommit(ref: string): Promise<{ hash: string }>;
  getObjectDetails(ref: string, path: string): Promise<{ mode: string; object: string; size: number }>;
}

interface GitAPI {
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
  getRepository(uri: vscode.Uri): Repository | null;
}

export let api: GitAPI;
export async function initializeGitApi() {
  const extension = vscode.extensions.getExtension("vscode.git");
  if (!extension) {
    return;
  }

  if (!extension.isActive) {
    await extension.activate();
  }

  api = extension.exports.getAPI(1);
}
