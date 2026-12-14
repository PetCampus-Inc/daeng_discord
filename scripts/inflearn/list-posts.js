// Reads the project posts written by one Inflearn account.
// The public profile page is client-rendered and exposes no post list, so this
// uses the same JSON endpoint the community listing itself calls.
// Usage: node scripts/inflearn/list-posts.js 233779 [sinceDays]

const LIST_API = "https://ucc-api.inflearn.com/client/api/v2/projects";
const LIST_REFERER = "https://www.inflearn.com/community/projects";
const PAGE_SIZE = 50;
const MAX_PAGES = 400;
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function profileUserId(profileUrl) {
  const matched = String(profileUrl || "").match(/\/users\/(\d+)(?:\/|$)/);
  return matched ? matched[1] : "";
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

// Returns [{ href, title, createdAt, status }] for every project post the
// account wrote within `sinceDays`, newest first. Throws when the listing
// cannot be read, so callers can decide not to delete anything on bad input.
async function listProfileProjects(options = {}) {
  const {
    profileUrl = "",
    userId = profileUserId(profileUrl),
    sinceDays = 400,
    userAgent = DEFAULT_UA,
    log = console.log,
  } = options;
  if (!userId) throw new Error("Inflearn 프로필 URL에서 사용자 번호를 찾지 못했습니다.");

  const cutoff = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const found = new Map();
  let lastOldest = null;

  for (let pageNumber = 1; pageNumber <= MAX_PAGES; pageNumber++) {
    const url = `${LIST_API}?pageNumber=${pageNumber}&pageSize=${PAGE_SIZE}&order=recent`;
    const response = await fetch(url, {
      headers: { "User-Agent": userAgent, Referer: LIST_REFERER, Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Inflearn 프로젝트 목록 조회 실패 (${response.status})`);
    const payload = await response.json();
    const posts = (payload && payload.data && payload.data.posts) || [];
    if (!posts.length) break;

    for (const post of posts) {
      if (String(post.user_id) !== String(userId)) continue;
      const href = `https://www.inflearn.com/projects/${post.id}`;
      if (found.has(href)) continue;
      found.set(href, {
        href,
        title: decodeEntities(post.title),
        createdAt: post.createdAtUTC || "",
        status: post.status || "",
      });
    }

    lastOldest = posts[posts.length - 1].createdAtUTC || lastOldest;
    const oldestMs = Date.parse(lastOldest || "");
    if (Number.isFinite(oldestMs) && oldestMs < cutoff) break;
  }

  if (lastOldest && Date.parse(lastOldest) >= cutoff) {
    log(`  주의: ${sinceDays}일 범위를 다 돌지 못했습니다(마지막 확인 ${lastOldest}).`);
  }
  return [...found.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

module.exports = { listProfileProjects, profileUserId, decodeEntities };

if (require.main === module) {
  const userId = process.argv[2] || "";
  const sinceDays = Number(process.argv[3] || 400);
  if (!userId) {
    console.error("사용법: node scripts/inflearn/list-posts.js <userId> [sinceDays]");
    process.exit(2);
  }
  listProfileProjects({ userId, sinceDays })
    .then((posts) => {
      console.log(`${posts.length}건`);
      for (const post of posts) console.log(`${post.id || post.href}\t${post.createdAt}\t${post.status}\t${post.title}`);
    })
    .catch((error) => {
      console.error("ERROR:", error.message);
      process.exit(1);
    });
}
