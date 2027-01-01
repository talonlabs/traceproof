export const COMMENT_MARKER: string;
export const GITHUB_COMMENT_LIMIT: number;
export const TRUNCATION_NOTICE: string;

export function wrapStickyComment(markdown: string): string;
export function truncateComment(markdown: string, limit?: number): string;
export function isBotComment(comment: {
  user?: { login?: string; type?: string };
}): boolean;

export function findStickyComment(
  comments: Array<{
    id?: number;
    body?: string;
    user?: { login?: string; type?: string };
  }>,
):
  | {
      id?: number;
      body?: string;
      user?: { login?: string; type?: string };
    }
  | undefined;

export function planStickyComment(
  comments: Array<{
    id?: number;
    body?: string;
    user?: { login?: string; type?: string };
  }>,
  markdown: string,
): { action: "create" | "update"; commentId?: number; body: string };

export function listIssueComments(options: {
  apiUrl: string;
  owner: string;
  repo: string;
  issueNumber: number;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<Array<{ id?: number; body?: string }>>;

export function upsertStickyComment(options: {
  apiUrl: string;
  owner: string;
  repo: string;
  issueNumber: number;
  token: string;
  markdown: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  action: "create" | "update" | "skip";
  commentId?: number;
  body: string;
  updated: boolean;
  skipped?: boolean;
  status?: number;
}>;
