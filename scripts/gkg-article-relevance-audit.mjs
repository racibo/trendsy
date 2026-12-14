import fs from "node:fs/promises";
import path from "node:path";
import { buildRelevanceQueries, normalizeArticleUrl, summarizeArticleResults, selectDailyCandidateBatch } from "./gkg-article-relevance-utils.mjs";

const API = "https://api.gdeltproject.org/api/v2/doc/doc";
const INPUT = path.resolve("output/gkg-candidate-discovery.json");
const OUTPUT_DIR = path.resolve("output");
const TIMESPAN = process.env.GKG_RELEVANCE_TIMESPAN ?? "3days";
const MAX_RECORDS = Math.min(50, Math.max(1, Number(process.env.GKG_RELEVANCE_MAX_RECORDS ?? 20)));
const MAX_CANDIDATES = Math.min(40, Math.max(1, Number(process.env.GKG_RELEVANCE_MAX_CANDIDATES ?? 16)));
const RELEVANCE_BATCH_SIZE = Math.max(1, Number(process.env.GKG_RELEVANCE_BATCH_SIZE ?? 4));
const MIN_REQUEST_INTERVAL_MS = Math.max(10_000, Number(process.env.GKG_RELEVANCE_MIN_REQUEST_INTERVAL_MS ?? 180_000));
const MAX_ATTEMPTS = Math.min(5, Math.max(1, Number(process.env.GKG_RELEVANCE_MAX_ATTEMPTS ?? 4)));
const USER_AGENT = "Trendsy-GKG-Article-Relevance-Audit/1.0 (research prototype)";
let lastRequestStartedAt = 0;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function retryAfterMs(response) {
  const value = response.headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}
async function waitForRequestSlot() {
  const elapsed = Date.now() - lastRequestStartedAt;
  if (lastRequestStartedAt && elapsed < MIN_REQUEST_INTERVAL_MS) {
    await sleep(MIN_REQUEST_INTERVAL_MS - elapsed);
  }
  lastRequestStartedAt = Date.now();
}
async function fetchArticles(query) {
  const params = new URLSearchParams({
    query,
    mode: "artlist",
    format: "json",
    maxrecords: String(MAX_RECORDS),
    timespan: TIMESPAN,
    sort: "datedesc"
  });
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await waitForRequestSlot();
    try {
      const response = await fetch(API + "?" + params, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(60_000)
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 400);
        lastError = new Error("HTTP " + response.status + ": " + detail);
        if (response.status === 429 && attempt < MAX_ATTEMPTS) {
          const exponentialBackoff = Math.min(5 * 60_000 * (2 ** (attempt - 1)), 30 * 60_000);
          const delay = Math.max(retryAfterMs(response) ?? 0, exponentialBackoff);
          console.warn(`GDELT DOC HTTP 429; retrying attempt ${attempt + 1}/${MAX_ATTEMPTS} after ${Math.ceil(delay / 1000)}s`);
          await sleep(delay);
          continue;
        }
        if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
          await sleep(Math.min(15_000 * (2 ** (attempt - 1)), 2 * 60_000));
          continue;
        }
        break;
      }
      const contentType = response.headers.get("content-type") ?? "";
      const bodyText = await response.text();
      if (contentType.includes("text/html") || bodyText.trimStart().startsWith("<")) {
        throw new Error("GDELT returned an HTML/API error: " + bodyText.slice(0, 300));
      }
      const body = JSON.parse(bodyText);
      return {
        status: "ok",
        articles: (Array.isArray(body.articles) ? body.articles : []).map(item => ({
          url: item.url ?? null,
          title: item.title ?? "",
          seendate: item.seendate ?? null,
          domain: item.domain ?? null,
          language: item.language ?? null,
          sourcecountry: item.sourcecountry ?? null
        })).filter(item => item.url && item.title)
      };
    } catch (error) {
      lastError = error;
      if (attempt < MAX_ATTEMPTS) await sleep(Math.min(30_000 * (2 ** (attempt - 1)), 5 * 60_000));
    }
  }
  return { status: "error", error: String(lastError ?? "Unknown GDELT DOC API error") };
}

function renderMarkdown(report) {
  const lines = [
    "# GKG article relevance — headline evidence audit",
    "",
    "- Generated: " + report.generatedAt,
    "- Source: GDELT DOC 2.0 Article List API (" + report.timespan + ")",
    "- Audit status: " + report.status,
    "- Candidate pool size: " + report.candidatePoolSize,
    "- Daily batch: " + (report.batch.index + 1) + "/" + report.batch.count + " (" + report.batch.size + " candidates)",
    "- API queries completed: " + report.summary.successfulQueries + "/" + report.summary.requestedQueries,
    "- Candidates reviewed: " + report.summary.candidates,
    "- Successful candidate lookups: " + report.summary.successfulCandidates,
    "- Failed candidate lookups: " + report.summary.failedCandidates,
    "- Exact-phrase article results: " + report.summary.exactPhraseArticles,
    "- Repeat2 article results: " + report.summary.repeat2Articles,
    "- Exact candidate phrase in returned headlines: " + report.summary.headlineExactPhraseArticles,
    "- Mean candidate-token coverage in returned headlines: " + (report.summary.meanHeadlineTokenCoverage * 100).toFixed(1) + "%",
    "- Returned URLs matching GKG evidence URLs: " + report.summary.gkgEvidenceUrlMatches,
    "- Unique article URLs after within-candidate deduplication: " + report.summary.uniqueCandidateArticleUrls,
    "- URLs shared by multiple candidates: " + report.summary.crossCandidateSharedUrlCount,
    "- Top languages: " + report.summary.languageBreakdown.slice(0, 8).map(item => item.label + " (" + item.count + ")").join(", "),
    "- Top source countries: " + report.summary.sourceCountryBreakdown.slice(0, 8).map(item => item.label + " (" + item.count + ")").join(", "),
    "- Top domains: " + report.summary.topDomains.slice(0, 8).map(item => item.label + " (" + item.count + ")").join(", "),
    "",
    "## How to read this report",
    "",
    "- Each candidate has two independent searches: an exact-phrase search and the same phrase with GDELT's repeat2 operator applied to its longest token.",
    "- Headline phrase/token matches are mechanical signals only. A headline can mention a candidate without being about it, and an article can be about a candidate without naming it in the headline.",
    "- DOC API results are not the same fixed set of URLs as the GKG sample. Exact URL intersections are reported separately.",
    "- No candidate receives an automatic relevance label or popularity score. Human assessment fields remain blank.",
    "",
    "## Candidate evidence",
    ""
  ];
  for (const item of report.candidates) {
    lines.push(
      "### " + item.name,
      "",
      "- GKG sample: " + item.gkgUniqueArticles + " unique URLs / " + item.gkgUniqueDomains + " domains",
      "- Exact phrase: " + (item.exactPhrase.status === "ok" ? item.exactPhrase.returnedArticles + " articles" : "ERROR — " + item.exactPhrase.error),
      "- Repeat2: " + (item.repeat2.status === "ok" ? item.repeat2.returnedArticles + " articles" : "ERROR — " + item.repeat2.error)
    );
    for (const [label, group] of [["Exact phrase", item.exactPhrase], ["Repeat2", item.repeat2]]) {
      if (group.status !== "ok") continue;
      lines.push("", "**" + label + " headlines**", "");
      if (!group.articles.length) lines.push("- No articles returned");
      for (const article of group.articles.slice(0, 10)) {
        const flags = [
          article.headlineAssessment.exactPhraseInHeadline ? "exact phrase in headline" : null,
          article.matchesGkgEvidenceUrl ? "same URL as GKG evidence" : null
        ].filter(Boolean);
        const safeTitle = article.title.replaceAll("[", "\\[").replaceAll("]", "\\]");
        lines.push("- [" + safeTitle + "](" + article.url + ") — " + (article.domain ?? "unknown domain") + "; " + (article.language ?? "language unknown") + "; " + (article.sourcecountry ?? "country unknown") + "; token coverage " + (article.headlineAssessment.tokenCoverage * 100).toFixed(0) + "%; matched tokens: " + (article.headlineAssessment.matchedCandidateTokens.join(", ") || "none") + (flags.length ? " (" + flags.join(", ") + ")" : ""));
      }
    }
    lines.push("", "- Manual headline-focus assessment: " + (item.manualAssessment.headlineFocus ?? "not assessed"), "- Manual evidence-relevance assessment: " + (item.manualAssessment.evidenceRelevance ?? "not assessed"), "");
  }
  lines.push(
    "## Interpretation limits",
    "",
    "- GDELT DOC searches full article text, but this audit only receives article-list metadata and headlines; it does not fetch or read full article bodies.",
    "- repeat2 is a heuristic for repeated mention, not proof of article focus.",
    "- Exact phrase matching can miss spelling variants, aliases, transliterations, and articles that discuss an event without naming the entity.",
    "- Search windows and indexing can change between runs. This is a reproducible procedure, not a frozen global sample.",
    "- The report is a review dataset. Do not use these counts directly as league points or automatically discard candidates.",
    ""
  );
  return lines.join("\n");
}

const discovery = JSON.parse(await fs.readFile(INPUT, "utf8"));
const sample = Array.isArray(discovery.manualReviewSample) ? discovery.manualReviewSample : [];
if (!sample.length) throw new Error("GKG discovery report has no manualReviewSample rows");
const candidates = [];
const strataOrder = ["high_frequency", "single_token_name", "medium_frequency", "low_frequency", "domain_concentrated", "low_domain_diversity", "no_entity_cross_signal", "variant_rich", "publisher_name_overlap"];
const selected = new Map();
for (const stratum of strataOrder) {
  const matches = sample.filter(item => (item.strata ?? []).includes(stratum));
  for (const candidate of matches.slice(0, 2)) {
    if (selected.size >= MAX_CANDIDATES) break;
    selected.set(candidate.normalizedName, candidate);
  }
  if (selected.size >= MAX_CANDIDATES) break;
}
for (const candidate of sample) {
  if (selected.size >= MAX_CANDIDATES) break;
  selected.set(candidate.normalizedName, candidate);
}
const candidatePool = [...selected.values()];
const utcDayIndex = Math.floor(Date.now() / 86_400_000);
const batch = selectDailyCandidateBatch(candidatePool, RELEVANCE_BATCH_SIZE, utcDayIndex);
console.log(`Daily relevance batch ${batch.batchIndex + 1}/${batch.batchCount}: ${batch.candidates.length} of ${candidatePool.length} candidates`);
for (const candidate of batch.candidates) {
  const queries = buildRelevanceQueries(candidate.name);
  console.log("Checking " + candidate.name);
  const exact = await fetchArticles(queries.exactPhrase);
  const repeat = await fetchArticles(queries.repeatQuery);
  const exactArticles = exact.status === "ok" ? exact.articles : [];
  const repeatArticles = repeat.status === "ok" ? repeat.articles : [];
  const summary = summarizeArticleResults(
    candidate.name,
    (candidate.evidence ?? []).map(item => item.url),
    exactArticles,
    repeatArticles
  );
  candidates.push({
    name: candidate.name,
    normalizedName: candidate.normalizedName,
    gkgUniqueArticles: candidate.uniqueArticles,
    gkgUniqueDomains: candidate.uniqueDomains,
    gkgReviewFlags: candidate.reviewFlags ?? [],
    gkgEvidence: candidate.evidence ?? [],
    exactPhrase: { status: exact.status, error: exact.error ?? null, ...summary.exactPhrase },
    repeat2: { status: repeat.status, error: repeat.error ?? null, ...summary.repeat2 },
    manualAssessment: summary.manualAssessment,
    queryDiagnostics: { exactPhrase: queries.exactPhrase, repeatQuery: queries.repeatQuery, repeatedToken: queries.repeatedToken }
  });
}
const uniqueArticleRows = new Map();
const urlsByCandidate = new Map();
for (const candidate of candidates) {
  for (const group of [candidate.exactPhrase, candidate.repeat2]) {
    if (group.status !== "ok") continue;
    for (const article of group.articles) {
      const normalizedUrl = normalizeArticleUrl(article.url);
      if (!normalizedUrl) continue;
      const key = candidate.normalizedName + "|" + normalizedUrl;
      if (!uniqueArticleRows.has(key)) uniqueArticleRows.set(key, { ...article, candidate: candidate.name });
      if (!urlsByCandidate.has(normalizedUrl)) urlsByCandidate.set(normalizedUrl, new Set());
      urlsByCandidate.get(normalizedUrl).add(candidate.normalizedName);
    }
  }
}
const uniqueArticles = [...uniqueArticleRows.values()];
const countBy = (field) => Object.entries(uniqueArticles.reduce((counts, item) => {
  const value = item[field] || "unknown";
  counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}, {})).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([label, count]) => ({ label, count }));
const crossCandidateSharedUrlCount = [...urlsByCandidate.values()].filter(names => names.size > 1).length;
const requestedQueries = candidates.length * 2;
const failedQueries = candidates.reduce((sum, item) => sum + (item.exactPhrase.status === "ok" ? 0 : 1) + (item.repeat2.status === "ok" ? 0 : 1), 0);
const successfulQueries = requestedQueries - failedQueries;
const report = {
  schemaVersion: 1,
  source: "GDELT DOC 2.0 API — artlist",
  generatedAt: new Date().toISOString(),
  timespan: TIMESPAN,
  maxRecordsPerQuery: MAX_RECORDS,
  status: failedQueries === 0 && candidates.length > 0 ? "COMPLETE" : "PARTIAL",
  requestedCandidates: candidates.length,
  candidatePoolSize: candidatePool.length,
  candidateLimit: MAX_CANDIDATES,
  requestedQueries,
  batch: { size: batch.batchSize, index: batch.batchIndex, count: batch.batchCount, startIndex: batch.startIndex, utcDayIndex },
  summary: {
    requestedQueries,
    successfulQueries,
    failedQueries,
    candidates: candidates.length,
    successfulCandidates: candidates.filter(item => item.exactPhrase.status === "ok" || item.repeat2.status === "ok").length,
    failedCandidates: candidates.filter(item => item.exactPhrase.status !== "ok" && item.repeat2.status !== "ok").length,
    exactPhraseArticles: candidates.reduce((sum, item) => sum + item.exactPhrase.returnedArticles, 0),
    repeat2Articles: candidates.reduce((sum, item) => sum + item.repeat2.returnedArticles, 0),
    uniqueCandidateArticleUrls: uniqueArticles.length,
    headlineExactPhraseArticles: uniqueArticles.filter(item => item.headlineAssessment.exactPhraseInHeadline).length,
    meanHeadlineTokenCoverage: uniqueArticles.length
      ? Number((uniqueArticles.reduce((sum, item) => sum + item.headlineAssessment.tokenCoverage, 0) / uniqueArticles.length).toFixed(4))
      : 0,
    gkgEvidenceUrlMatches: uniqueArticles.filter(item => item.matchesGkgEvidenceUrl).length,
    crossCandidateSharedUrlCount,
    languageBreakdown: countBy("language"),
    sourceCountryBreakdown: countBy("sourcecountry"),
    topDomains: countBy("domain")
  },
  candidates
};
await fs.mkdir(OUTPUT_DIR, { recursive: true });
await fs.writeFile(path.join(OUTPUT_DIR, "gkg-article-relevance.json"), JSON.stringify(report, null, 2) + "\n");
await fs.writeFile(path.join(OUTPUT_DIR, "gkg-article-relevance.md"), renderMarkdown(report));
console.log(JSON.stringify({ status: report.status, batch: report.batch, summary: report.summary, json: "output/gkg-article-relevance.json", markdown: "output/gkg-article-relevance.md" }, null, 2));
