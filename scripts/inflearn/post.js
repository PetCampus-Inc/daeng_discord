// Auto-post a project recruitment article to Inflearn community.
// Usage:
//   node scripts/inflearn/post.js
//   INFLEARN_CONFIG=./config.js node scripts/inflearn/post.js
//   INFLEARN_DRY_RUN=1 node scripts/inflearn/post.js
//   INFLEARN_SKIP_DUPLICATE_DELETE=1 node scripts/inflearn/post.js
//   INFLEARN_KEEP_LATEST_DUPLICATE=1 INFLEARN_CLEANUP_ONLY=1 node scripts/inflearn/post.js
//   INFLEARN_DELETE_ALL_KNOCKDOG=1 INFLEARN_CLEANUP_ONLY=1 node scripts/inflearn/post.js

const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const { listProfileProjects } = require("./list-posts");

const STATE_PATH = path.join(__dirname, "state.json");
const CONFIG_REL = process.env.INFLEARN_CONFIG || "./config.js";
const CONFIG_PATH = path.isAbsolute(CONFIG_REL)
  ? CONFIG_REL
  : path.resolve(__dirname, CONFIG_REL);
const config = require(CONFIG_PATH);

const POST_URL = "https://www.inflearn.com/community/post/new?category=PROJECT";
const PROFILE_URL = "https://biz.inflearn.com/users/233779/@cjy92496609";
const ART_DIR = "/tmp/inflearn-debug";
const headful = process.env.HEADFUL === "1";
const dryRun = process.env.INFLEARN_DRY_RUN === "1" || config.dryRun;
const skipDuplicateDelete = process.env.INFLEARN_SKIP_DUPLICATE_DELETE === "1";
const keepLatestDuplicate = process.env.INFLEARN_KEEP_LATEST_DUPLICATE === "1";
const cleanupOnly = process.env.INFLEARN_CLEANUP_ONLY === "1";
const deleteAllKnockdog = process.env.INFLEARN_DELETE_ALL_KNOCKDOG === "1";
const debugDetailUrl = process.env.INFLEARN_DEBUG_DETAIL || "";
const cleanupUrls = String(process.env.INFLEARN_CLEANUP_URLS || "")
  .split(",")
  .map((value) => value.trim())
  .filter((value) => /^https:\/\/www\.inflearn\.com\/projects\/\d+(?:\/|$)/.test(value));
// 이 계정으로 올린 모집글은 제목이 버전마다 바뀌므로, 같은 공고로 보는 제목 키워드로 묶는다.
const KNOCKDOG_TITLE_KEYWORDS = ["반려견 유치원 플랫폼", "반려견 유치원"];
// 목록 API를 몇 일 전까지 훑을지(모집 주기보다 넉넉하게).
const LIST_SINCE_DAYS = Number(process.env.INFLEARN_LIST_SINCE_DAYS || 400);
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function makeContext(browser) {
  const opts = {
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1280, height: 900 },
    userAgent: UA,
  };
  if (fs.existsSync(STATE_PATH)) opts.storageState = STATE_PATH;
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    Object.defineProperty(navigator, "languages", { get: () => ["ko-KR", "ko", "en-US", "en"] });
    Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
    window.chrome = { runtime: {} };
  });
  return ctx;
}

async function fillEditor(page, text) {
  const editor = page.locator(".tiptap.ProseMirror, [role='textbox'][contenteditable='true']").first();
  await editor.waitFor({ state: "visible", timeout: 15000 });
  await editor.click();
  try {
    await editor.fill(text);
  } catch (_) {
    const selectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
    await page.keyboard.press(selectAll);
    await page.keyboard.press("Delete");
    await page.keyboard.insertText(text);
  }
}

async function fillTags(page, tags) {
  if (!Array.isArray(tags) || !tags.length) return;
  const input = page.locator("input[aria-label='tag'], input[placeholder*='태그']").first();
  await input.waitFor({ state: "visible", timeout: 10000 });
  for (const tag of tags) {
    await input.fill(tag);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
  }
}

function normalizeText(text) {
  return String(text || "").normalize("NFC").replace(/\s+/g, " ").trim();
}

async function clickConfirming(page, action) {
  page.once("dialog", async (dialog) => {
    console.log(`  확인창: ${dialog.message()}`);
    await dialog.accept();
  });
  await action();
}

async function expandProfilePosts(page) {
  for (let i = 0; i < 6; i++) {
    const before = await page.locator("a[href*='/projects/']").count().catch(() => 0);
    const moreBtn = page
      .getByRole("button", { name: /더\s*보기|더보기|More/i })
      .first();
    if (await moreBtn.isVisible().catch(() => false)) {
      await moreBtn.click();
      await page.waitForTimeout(1000);
    } else {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(800);
    }
    const after = await page.locator("a[href*='/projects/']").count().catch(() => 0);
    if (after === before && !(await moreBtn.isVisible().catch(() => false))) break;
  }
}

async function findProjectLinks(page) {
  const targetTitle = normalizeText(config.title);
  const anchors = await page.evaluate(({ title, includeAll }) => {
    const normalize = (text) => String(text || "").normalize("NFC").replace(/\s+/g, " ").trim();
    const candidates = [];
    for (const anchor of document.querySelectorAll("a[href*='/projects/']")) {
      const text = normalize(anchor.innerText || anchor.textContent);
      if (!includeAll && text !== title && !text.includes(title)) continue;
      candidates.push({ href: anchor.href, title: text });
    }
    return Array.from(new Map(candidates.map((item) => [item.href, item])).values());
  }, { title: targetTitle, includeAll: deleteAllKnockdog });

  const candidates = anchors.map((item) => ({ ...item, trusted: deleteAllKnockdog }));

  if (deleteAllKnockdog) {
    const response = await fetch(PROFILE_URL, { headers: { "User-Agent": UA } });
    if (!response.ok) throw new Error(`Inflearn 공개 프로필 조회 실패 (${response.status})`);
    const html = await response.text();
    const publicLinks = html.match(/https:\/\/www\.inflearn\.com\/projects\/\d+\/[^"'<>\\\s]+/g) || [];
    for (const href of publicLinks) candidates.push({ href, title: "", trusted: true });
    console.log(`→ 공개 프로필 HTML에서 프로젝트 링크 ${new Set(publicLinks).size}개 확인`);
  }

  // 프로필 화면은 로그인 상태에서도 글 목록을 그리지 않으므로,
  // 커뮤니티 목록이 쓰는 공개 API로 이 계정의 글을 직접 모은다.
  try {
    const own = await listProfileProjects({ profileUrl: PROFILE_URL, sinceDays: LIST_SINCE_DAYS });
    console.log(`→ 인프런 목록 API에서 본인 글 ${own.length}개 확인`);
    for (const post of own) {
      const isKnockdog = KNOCKDOG_TITLE_KEYWORDS.some((keyword) => normalizeText(post.title).includes(keyword));
      candidates.push({
        href: post.href,
        title: normalizeText(post.title),
        createdAt: post.createdAt,
        status: post.status,
        trusted: deleteAllKnockdog || isKnockdog,
      });
    }
  } catch (e) {
    console.warn(`→ 인프런 목록 API 조회 실패, 프로필 화면 기준으로 계속: ${e.message}`);
  }

  for (const href of cleanupUrls) candidates.push({ href, title: "", trusted: true });
  if (cleanupUrls.length) {
    console.log(`→ 수동 지정 프로젝트 링크 ${cleanupUrls.length}개 확인`);
  }

  return Array.from(new Map(candidates.map((item) => [item.href, item])).values());
}

// 삭제 버튼은 현재 인프런 상세 페이지의 여러 가지 모습(직접 노출 / 더보기 메뉴 안)을
// 모두 시도해 찾는다. 찾으면 그 요소를 data-pickle-delete로 표시해 돌려준다.
async function findDeleteControl(page) {
  const search = async () =>
    page.evaluate(() => {
      const clean = (text) => String(text || "").replace(/\s+/g, " ").trim();
      const scored = [];
      for (const el of document.querySelectorAll("button, a, [role='button'], [role='menuitem'], li")) {
        const text = clean(el.innerText || el.getAttribute("aria-label") || "");
        if (text !== "삭제" && text !== "삭제하기" && text !== "글 삭제") continue;
        const chain = [];
        let node = el;
        for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
          chain.push(String(node.className || "") + " " + node.tagName);
        }
        const context = chain.join(" ");
        let score = 0;
        if (/post|article|detail|board|content/i.test(context)) score += 3;
        if (/comment|reply|답변|댓글/i.test(context)) score -= 6;
        if (el.tagName === "BUTTON") score += 2;
        scored.push({ el, score, text });
      }
      scored.sort((a, b) => b.score - a.score);
      const best = scored[0];
      if (!best || best.score < 0) return null;
      best.el.setAttribute("data-pickle-delete", "1");
      return best.el.outerHTML.slice(0, 200);
    });

  let found = await search().catch(() => null);
  if (found) return page.locator("[data-pickle-delete='1']").first();

  // 더보기(⋯) 메뉴 안에 숨어 있는 경우
  const moreButtons = page
    .locator("button, [role='button']")
    .filter({ hasText: /더보기|메뉴/ })
    .or(page.locator("button[aria-label*='more' i], button[aria-label*='더보기'], button[class*='more'], button[class*='menu']"));
  const moreCount = await moreButtons.count().catch(() => 0);
  for (let i = 0; i < Math.min(moreCount, 6); i++) {
    const button = moreButtons.nth(i);
    if (!(await button.isVisible().catch(() => false))) continue;
    await button.click({ force: true }).catch(() => {});
    await page.waitForTimeout(800);
    found = await search().catch(() => null);
    if (found) return page.locator("[data-pickle-delete='1']").first();
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(300);
  }

  const fallback = page.locator("button.post__remove-btn, button.e-remove").first();
  if ((await fallback.count().catch(() => 0)) > 0) return fallback;
  return null;
}

async function deleteProjectFromDetail(page, candidate, index, dryRunMode = false) {
  const projectUrl = candidate.href;
  console.log(`→ 인프런 중복 글 #${index} 상세 확인: ${projectUrl}`);
  await page.goto(projectUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2000);

  const bodyText = normalizeText(await page.locator("body").innerText({ timeout: 10000 }).catch(() => ""));
  const titleConfirmed = bodyText.includes(normalizeText(config.title));
  if (!candidate.trusted && !titleConfirmed) {
    console.warn("  제목이 상세 페이지에서 다시 확인되지 않아 삭제를 건너뜁니다.");
    return false;
  }
  if (!bodyText.includes("home.knockdog.net/careers")) {
    console.warn("  커리어 페이지 URL이 상세 페이지에서 확인되지 않아 삭제를 건너뜁니다.");
    return false;
  }

  const deleteButton = await findDeleteControl(page);
  if (!deleteButton) {
    console.warn("  삭제 버튼을 찾지 못해 건너뜁니다.");
    if (index === 1) await page.screenshot({ path: `${ART_DIR}/delete-button-missing.png`, fullPage: true });
    return false;
  }

  if (dryRunMode) {
    console.log("  DRY RUN 삭제 가능: 제목/커리어 URL/삭제 버튼 확인됨");
    return true;
  }

  if (index === 1) await page.screenshot({ path: `${ART_DIR}/before-delete.png`, fullPage: true });

  await clickConfirming(page, async () => {
    await deleteButton.click({ force: true }).catch(async () => {
      await deleteButton.evaluate((button) => button.click());
    });
  });

  const confirmButton = page
    .locator("button.e-confirm")
    .or(page.getByRole("button", { name: /^(확인|삭제|삭제하기)$/ }))
    .last();
  await confirmButton.waitFor({ state: "visible", timeout: 5000 });
  await clickConfirming(page, async () => {
    await confirmButton.click();
  });

  await page.waitForTimeout(2500);
  const afterText = normalizeText(await page.locator("body").innerText({ timeout: 10000 }).catch(() => ""));
  const gone = !afterText.includes("home.knockdog.net/careers") || /Page Not Found|404/.test(afterText);
  console.log(gone ? "  삭제 확인" : "  삭제 요청 완료(반영 여부는 다음 실행에서 재확인)");
  return gone;
}

async function deleteDuplicateProjects(page) {
  if (skipDuplicateDelete) {
    console.log("→ 인프런 중복 글 삭제 건너뜀 (INFLEARN_SKIP_DUPLICATE_DELETE=1)");
    return;
  }

  console.log(
    deleteAllKnockdog
      ? "→ 인프런 프로필에서 Knockdog 모집글 전체 확인"
      : "→ 인프런 프로필에서 중복 제목 확인"
  );
  await page.goto(PROFILE_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(3500);

  const bodyText = await page.locator("body").innerText().catch(() => "");
  if (/로그인|회원가입/.test(bodyText) && !/프로필|대시보드|작성한 게시글/.test(bodyText)) {
    throw new Error("Inflearn 로그인 세션이 만료된 것 같습니다.");
  }

  await expandProfilePosts(page);
  const candidates = await findProjectLinks(page);
  console.log(`→ 인프런 게시글 후보 ${candidates.length}개`);
  const targets = keepLatestDuplicate && !deleteAllKnockdog ? candidates.slice(1) : candidates;
  if (keepLatestDuplicate && !deleteAllKnockdog && candidates[0]) {
    console.log(`→ 최신 중복 글 1개 보존: ${candidates[0].href}`);
  }
  console.log(`→ 인프런 삭제 대상 ${targets.length}개`);

  if (dryRun) {
    let verified = 0;
    for (let i = 0; i < targets.length; i++) {
      console.log(`  DRY RUN 삭제 대상: ${targets[i].href}`);
      try {
        if (await deleteProjectFromDetail(page, targets[i], i + 1, true)) verified++;
      } catch (e) {
        console.warn(`  DRY RUN 상세 확인 실패, 계속 진행: ${e.message}`);
      }
    }
    console.log(`→ DRY RUN 인프런 중복 글 검증 완료: ${verified}/${targets.length}`);
    return;
  }

  let deleted = 0;
  const failed = [];
  for (let i = 0; i < targets.length; i++) {
    try {
      if (await deleteProjectFromDetail(page, targets[i], i + 1)) deleted++;
      else failed.push(targets[i].href);
    } catch (e) {
      failed.push(targets[i].href);
      console.warn(`  인프런 중복 글 #${i + 1} 삭제 실패, 새 글 등록은 계속 진행: ${e.message}`);
    }
  }
  console.log(`→ 인프런 중복 글 삭제 완료: ${deleted}/${targets.length}`);
  if (failed.length) {
    console.log("→ 삭제되지 않은 글:");
    for (const href of failed) console.log(`   ${href}`);
  }
}

async function inspectDetailPage(page, url) {
  console.log(`→ 상세 페이지 구조 조사: ${url}`);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(3500);
  await page.screenshot({ path: `${ART_DIR}/debug-detail.png`, fullPage: true });
  const info = await page.evaluate(() => {
    const describe = (el) => ({
      tag: el.tagName,
      text: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 60),
      cls: String(el.className || "").slice(0, 160),
      html: el.outerHTML.slice(0, 400),
    });
    const all = [];
    const matched = [];
    document.querySelectorAll("button, a, [role='button'], [role='menuitem'], [role='menu']").forEach((el) => {
      const item = describe(el);
      all.push(item);
      if (/삭제|수정|더보기|메뉴|관리|신고|edit|delete|more/i.test(item.text)) matched.push(item);
    });
    return {
      url: location.href,
      docTitle: document.title,
      loggedInHint: /로그아웃|마이페이지|프로필/.test(document.body.innerText || ""),
      matched,
      allCount: all.length,
      all: all.slice(0, 60),
      bodyText: (document.body.innerText || "").slice(0, 1200),
    };
  });
  console.log(JSON.stringify(info, null, 1));
  fs.writeFileSync(`${ART_DIR}/debug-detail.html`, await page.content());
  console.log(`스크린샷: ${ART_DIR}/debug-detail.png · HTML: ${ART_DIR}/debug-detail.html`);
}

(async () => {
  fs.mkdirSync(ART_DIR, { recursive: true });
  const browser = await chromium.launch({
    headless: !headful,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=AutomationControlled",
    ],
    ignoreDefaultArgs: ["--enable-automation"],
  });
  const ctx = await makeContext(browser);
  const page = await ctx.newPage();

  const responses = [];
  const projectResponses = [];
  page.on("response", (res) => {
    const url = res.url();
    if (url.includes("inflearn.com")) {
      responses.push({ method: res.request().method(), status: res.status(), url });
    }
    if (url.includes("ucc-api.inflearn.com/client/api/v1/projects")) {
      projectResponses.push(res);
    }
  });

  try {
    if (debugDetailUrl) {
      await inspectDetailPage(page, debugDetailUrl);
      await browser.close();
      return;
    }
    await deleteDuplicateProjects(page);
  } catch (e) {
    console.warn(`→ 인프런 중복 글 삭제 단계 실패, 새 글 등록은 계속 진행: ${e.message}`);
  }

  if (cleanupOnly) {
    console.log("CLEANUP ONLY — 새 글 등록 안 함.");
    await ctx.storageState({ path: STATE_PATH, indexedDB: true }).catch(() => {});
    await browser.close();
    return;
  }

  const res = await page.goto(POST_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(3500);
  if (res && res.status() === 403) {
    await page.screenshot({ path: `${ART_DIR}/forbidden.png`, fullPage: true });
    console.error("Inflearn이 headless 브라우저 접근을 403으로 거부했습니다.");
    process.exit(4);
  }

  const titleInput = page.locator("textarea[aria-label='title'], textarea[placeholder*='제목']").first();
  await titleInput.waitFor({ state: "visible", timeout: 15000 });
  await titleInput.fill(config.title);

  await fillTags(page, config.tags || ["사이드프로젝트", "팀프로젝트", "프로젝트"]);
  await fillEditor(page, config.body);

  await page.screenshot({ path: `${ART_DIR}/before-submit.png`, fullPage: true });
  if (dryRun) {
    console.log("DRY RUN — 등록 안 함.");
    await ctx.storageState({ path: STATE_PATH, indexedDB: true }).catch(() => {});
    await browser.close();
    return;
  }

  const submit = page.locator("button[type='submit']").last();
  await submit.waitFor({ state: "visible", timeout: 15000 });
  await submit.click();
  await page.waitForTimeout(3500);
  await page.screenshot({ path: `${ART_DIR}/after-submit.png`, fullPage: true });

  const bodyText = await page.locator("body").innerText().catch(() => "");
  const visibleErrors = await page.evaluate(() => {
    const selectors = [
      "[role='alert']",
      "[class*='error']",
      "[class*='Error']",
      "[class*='modal']",
      "[class*='Modal']",
    ];
    const texts = [];
    document.querySelectorAll(selectors.join(",")).forEach((el) => {
      const text = (el.innerText || "").trim();
      if (text && text.length < 500) texts.push(text);
    });
    return [...new Set(texts)];
  }).catch(() => []);
  for (const res of projectResponses) {
    const body = await res.text().catch((e) => `<<body read failed: ${e.message}>>`);
    console.log(`Inflearn project API ${res.status()}: ${body.slice(0, 2000)}`);
  }
  if (visibleErrors.length) {
    console.log("Visible messages:", visibleErrors);
    if (visibleErrors.some((text) => /error saving post|오류|실패|error/i.test(text))) {
      console.error("Inflearn 화면에 저장 실패 메시지가 표시됐습니다.");
      process.exit(5);
    }
  }
  if (/로그인|회원가입/.test(bodyText) && page.url().includes("/login")) {
    console.error("Inflearn 로그인 세션이 만료된 것 같습니다. scripts/inflearn/login.js 로 재로그인하세요.");
    process.exit(3);
  }

  console.log("\n=== Inflearn responses ===");
  for (const r of responses.slice(-30)) console.log(`${r.method} ${r.status} ${r.url}`);
  console.log("최종 URL:", page.url());
  console.log(`스크린샷: ${ART_DIR}/before-submit.png, ${ART_DIR}/after-submit.png`);

  await ctx.storageState({ path: STATE_PATH, indexedDB: true }).catch((e) => {
    console.warn("세션 저장 실패:", e.message);
  });
  await browser.close();
})().catch((err) => {
  console.error("ERROR:", err);
  process.exit(1);
});
