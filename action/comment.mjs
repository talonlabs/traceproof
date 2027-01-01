export const COMMENT_MARKER = "<!-- traceproof-pr-report -->";
export const GITHUB_COMMENT_LIMIT = 65536;
export const TRUNCATION_NOTICE =
  "\n\n_TraceProof truncated this report to fit GitHub's 65,536-character comment limit._\n";

export function wrapStickyComment(markdown) {
  const body = String(markdown ?? "").trimEnd();
  if (body.includes(COMMENT_MARKER)) {
    return `${body}\n`;
  }
  return `${COMMENT_MARKER}\n${body}\n`;
}

export function truncateComment(markdown, limit = GITHUB_COMMENT_LIMIT) {
  const wrapped = wrapStickyComment(markdown);
  if (wrapped.length <= limit) {
    return wrapped;
  }
  const budget = Math.max(0, limit - TRUNCATION_NOTICE.length);
  return `${wrapped.slice(0, budget).trimEnd()}${TRUNCATION_NOTICE}`;
}

export function isBotComment(comment) {
  const login = comment?.user?.login;
  const type = comment?.user?.type;
  return type === "Bot" || login === "github-actions[bot]";
}

export function findStickyComment(comments) {
  if (!Array.isArray(comments)) {
    return undefined;
  }
  return comments.find(
    (comment) =>
      isBotComment(comment) &&
      typeof comment?.body === "string" &&
      comment.body.includes(COMMENT_MARKER),
  );
}

export function planStickyComment(comments, markdown) {
  const body = truncateComment(markdown);
  const existing = findStickyComment(comments);
  if (existing && existing.id !== undefined) {
    return { action: "update", commentId: existing.id, body };
  }
  return { action: "create", body };
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "traceproof-action",
  };
}

function nextLink(header) {
  if (!header) {
    return undefined;
  }
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>;\s*rel="next"/);
    if (match) {
      return match[1];
    }
  }
  return undefined;
}

export async function listIssueComments({ apiUrl, owner, repo, issueNumber, token, fetchImpl }) {
  const fetchFn = fetchImpl ?? fetch;
  const comments = [];
  let url = `${apiUrl.replace(/\/$/, "")}/repos/${owner}/${repo}/issues/${issueNumber}/comments?per_page=100`;
  while (url) {
    const response = await fetchFn(url, { headers: githubHeaders(token) });
    if (!response.ok) {
      const error = new Error(`GitHub list comments failed with HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const page = await response.json();
    if (!Array.isArray(page)) {
      throw new Error("GitHub list comments returned a non-array payload");
    }
    comments.push(...page);
    url = nextLink(response.headers.get("link"));
  }
  return comments;
}

export async function upsertStickyComment({
  apiUrl,
  owner,
  repo,
  issueNumber,
  token,
  markdown,
  fetchImpl,
}) {
  const fetchFn = fetchImpl ?? fetch;
  try {
    const comments = await listIssueComments({
      apiUrl,
      owner,
      repo,
      issueNumber,
      token,
      fetchImpl: fetchFn,
    });
    const plan = planStickyComment(comments, markdown);
    const root = apiUrl.replace(/\/$/, "");
    if (plan.action === "update") {
      const response = await fetchFn(
        `${root}/repos/${owner}/${repo}/issues/comments/${plan.commentId}`,
        {
          method: "PATCH",
          headers: { ...githubHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify({ body: plan.body }),
        },
      );
      if (response.status === 403) {
        return { ...plan, updated: false, skipped: true, status: 403 };
      }
      if (!response.ok) {
        throw new Error(`GitHub update comment failed with HTTP ${response.status}`);
      }
      return { ...plan, updated: true, skipped: false };
    }
    const response = await fetchFn(
      `${root}/repos/${owner}/${repo}/issues/${issueNumber}/comments`,
      {
        method: "POST",
        headers: { ...githubHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({ body: plan.body }),
      },
    );
    if (response.status === 403) {
      return { ...plan, updated: false, skipped: true, status: 403 };
    }
    if (!response.ok) {
      throw new Error(`GitHub create comment failed with HTTP ${response.status}`);
    }
    return { ...plan, updated: false, skipped: false };
  } catch (error) {
    if (error && typeof error === "object" && error.status === 403) {
      return { action: "skip", skipped: true, status: 403, body: truncateComment(markdown) };
    }
    throw error;
  }
}
