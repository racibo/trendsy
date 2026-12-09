function safeCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function sortedCounts(counts) {
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

function parseDomain(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "ac.uk", "co.uk", "gov.uk", "org.uk", "com.au", "net.au", "org.au",
  "co.nz", "org.nz", "govt.nz", "co.jp", "ne.jp", "or.jp",
  "com.br", "net.br", "org.br", "com.cn", "net.cn", "org.cn",
  "com.hk", "net.hk", "org.hk", "com.sg", "net.sg", "org.sg",
  "com.my", "net.my", "org.my", "com.ph", "net.ph", "org.ph",
  "com.tw", "net.tw", "org.tw", "co.za", "com.mx", "com.tr",
  "com.ar", "com.pl", "com.ua"
]);

function publisherFamily(value) {
  const host = parseDomain(value);
  if (!host) return null;
  const labels = host.split(".");
  if (labels.length <= 2) return host;
  const suffix = labels.slice(-2).join(".");
  const suffixLength = MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix) ? 2 : 1;
  return labels.slice(-(suffixLength + 1)).join(".");
}

function countBy(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const key = keyFn(item);
    if (!key) continue;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return sortedCounts(counts);
}

function share(count, total) {
  return total ? Number((count / total).toFixed(4)) : 0;
}

function possibleSyndicationKey(item) {
  let parsed;
  try { parsed = new URL(item.url); } catch { return null; }
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  const lastSegment = path.split("/").filter(Boolean).at(-1) ?? "";
  const context = String(item.context ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  // Require a distinctive article slug and a substantial identical context snippet.
  // This deliberately favors precision over catching every syndicated copy.
  if (path.length < 30 || lastSegment.length < 12 || context.length < 30) return null;
  return { key: path + "|" + context, path };
}

function detectPossibleSyndication(evidence) {
  const groups = new Map();
  for (const item of evidence) {
    const fingerprint = possibleSyndicationKey(item);
    if (!fingerprint) continue;
    if (!groups.has(fingerprint.key)) groups.set(fingerprint.key, { path: fingerprint.path, items: [] });
    groups.get(fingerprint.key).items.push(item);
  }

  const clusters = [];
  const clusterByUrl = new Map();
  for (const group of groups.values()) {
    const domains = [...new Set(group.items.map(item => item.domain))].sort();
    if (domains.length < 2) continue;
    const id = "S" + (clusters.length + 1);
    const cluster = {
      id,
      urlPath: group.path,
      copyCount: group.items.length,
      hostCount: domains.length,
      hosts: domains,
      evidenceUrls: group.items.map(item => item.url)
    };
    clusters.push(cluster);
    for (const item of group.items) clusterByUrl.set(item.url, id);
  }

  return {
    clusters,
    clusterByUrl,
    possibleSyndicatedEvidenceCopies: clusters.reduce((sum, item) => sum + item.copyCount - 1, 0)
  };
}

export function buildCandidateReview(item) {
  const evidence = [];
  const seenUrls = new Set();
  for (const record of Array.isArray(item.evidence) ? item.evidence : []) {
    const url = typeof record?.url === "string" ? record.url : "";
    const domain = parseDomain(url);
    if (!domain || seenUrls.has(url)) continue;
    seenUrls.add(url);
    evidence.push({
      url,
      domain,
      publisherFamily: publisherFamily(url),
      lang: String(record.lang ?? "unknown").toLowerCase(),
      matchType: record.matchType ?? "unknown",
      aliasMatches: Array.isArray(record.aliasMatches) ? record.aliasMatches : [],
      context: String(record.context ?? "").slice(0, 500),
      sampleHour: record.sampleHour ?? null,
      relevanceAssessment: "",
      entityResolutionAssessment: "",
      notes: ""
    });
  }

  const syndication = detectPossibleSyndication(evidence);
  for (const item of evidence) item.possibleSyndicationCluster = syndication.clusterByUrl.get(item.url) ?? null;

  const domainCounts = countBy(evidence, item => item.domain);
  const publisherFamilyCounts = countBy(evidence, item => item.publisherFamily);
  const languageCounts = countBy(evidence, item => item.lang);
  const matchTypeCounts = countBy(evidence, item => item.matchType);
  const topDomains = Object.entries(domainCounts).slice(0, 3);
  const topPublisherFamilies = Object.entries(publisherFamilyCounts).slice(0, 3);
  const topPublisherFamilyCount = topPublisherFamilies[0]?.[1] ?? 0;
  const topPublisherFamilyThreeCount = topPublisherFamilies.reduce((sum, [, count]) => sum + count, 0);
  const topDomainCount = topDomains[0]?.[1] ?? 0;
  const topThreeCount = topDomains.reduce((sum, [, count]) => sum + count, 0);
  const uniqueArticles = safeCount(item.uniqueArticles);
  const qualityFlags = [];
  if (!evidence.length) qualityFlags.push("no_evidence_in_sample");
  if (evidence.length < uniqueArticles) qualityFlags.push("evidence_is_capped_sample");
  if (evidence.length && topDomainCount / evidence.length >= 0.5) qualityFlags.push("evidence_sample_concentrated_in_one_domain");
  if (evidence.length && topPublisherFamilyCount / evidence.length >= 0.5) qualityFlags.push("evidence_sample_concentrated_in_one_publisher_family");
  if (evidence.length && topThreeCount / evidence.length >= 0.8) qualityFlags.push("evidence_sample_concentrated_in_three_domains");
  if (safeCount(item.contextFilteredMatchedRecords) > 0) qualityFlags.push("single_token_context_filtering_used");
  if (syndication.clusters.length) qualityFlags.push("possible_syndicated_evidence_detected");
  if (safeCount(item.multiwordPhraseMatchedRecords) > 0 && safeCount(item.contextFilteredMatchedRecords) > 0) {
    qualityFlags.push("mixed_match_methods_require_separate_review");
  }

  return {
    id: String(item.id ?? ""),
    label: String(item.label ?? item.name ?? item.id ?? "Unnamed candidate"),
    category: String(item.category ?? ""),
    locale: String(item.locale ?? ""),
    matchedRecords: safeCount(item.matchedRecords),
    uniqueArticles,
    multiwordPhraseMatchedRecords: safeCount(item.multiwordPhraseMatchedRecords),
    contextFilteredMatchedRecords: safeCount(item.contextFilteredMatchedRecords),
    evidenceCount: evidence.length,
    evidenceCoverage: share(evidence.length, uniqueArticles),
    domainCount: Object.keys(domainCounts).length,
    domainCounts,
    publisherFamilyCount: Object.keys(publisherFamilyCounts).length,
    publisherFamilyCounts,
    topPublisherFamily: topPublisherFamilies[0]?.[0] ?? null,
    topPublisherFamilyShare: share(topPublisherFamilyCount, evidence.length),
    topThreePublisherFamilyShare: share(topPublisherFamilyThreeCount, evidence.length),
    topDomain: topDomains[0]?.[0] ?? null,
    topDomainShare: share(topDomainCount, evidence.length),
    topThreeDomainShare: share(topThreeCount, evidence.length),
    possibleSyndicationClusters: syndication.clusters,
    possibleSyndicatedEvidenceCopies: syndication.possibleSyndicatedEvidenceCopies,
    languageCounts,
    matchTypeCounts,
    qualityFlags,
    reviewStatus: "manual_review_required",
    evidence
  };
}

export function createWebNgramsReviewAudit(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.results) || snapshot.results.length === 0) {
    throw new Error("Snapshot contains no candidate results.");
  }
  const sampling = snapshot.sampling ?? {};
  const candidates = snapshot.results.map(buildCandidateReview);
  const evidenceRows = candidates.flatMap(candidate => candidate.evidence.map(evidence => ({
    candidateId: candidate.id,
    candidateLabel: candidate.label,
    category: candidate.category,
    locale: candidate.locale,
    ...evidence
  })));

  return {
    schemaVersion: 3,
    source: snapshot.source ?? "GDELT Web News NGrams 3.0",
    generatedAt: snapshot.generatedAt ?? null,
    sampling: {
      status: sampling.status ?? "unknown",
      sampleHours: safeCount(sampling.sampleHours),
      successfulSampleHours: safeCount(sampling.successfulSampleHours),
      coverageStartUtc: sampling.coverageStartUtc ?? null,
      coverageEndUtc: sampling.coverageEndUtc ?? null
    },
    interpretation: {
      purpose: "Manual evidence review only; no popularity score, candidate ranking, or automatic exclusion.",
      limitation: "Host, publisher-family and language concentration describe only the capped evidence sample, not all matching articles or the full GDELT source population.",
      headlineAvailability: "Web NGrams evidence contains surrounding text snippets and URLs, not a verified article headline or full article body.",
      syndicationHeuristic: "Possible syndication clusters require the same distinctive URL path and normalized context snippet on at least two different hosts. This is a conservative review signal, not proof of identical full text or independent publisher ownership; it does not alter article or mention counts.",
      publisherFamilyHeuristic: "Publisher families approximate registrable domains using a small common multi-label public-suffix list. This groups subdomains such as local.iheart.com under iheart.com, but is not a full Public Suffix List and does not prove common ownership or editorial independence."
    },
    summary: {
      candidateCount: candidates.length,
      candidatesWithEvidence: candidates.filter(item => item.evidenceCount > 0).length,
      evidenceRows: evidenceRows.length,
      candidatesWithSingleDomainConcentration: candidates.filter(item => item.qualityFlags.includes("evidence_sample_concentrated_in_one_domain")).length,
      candidatesWithTopThreeDomainConcentration: candidates.filter(item => item.qualityFlags.includes("evidence_sample_concentrated_in_three_domains")).length,
      candidatesWithPossibleSyndication: candidates.filter(item => item.possibleSyndicationClusters.length > 0).length,
      candidatesWithPublisherFamilyConcentration: candidates.filter(item => item.qualityFlags.includes("evidence_sample_concentrated_in_one_publisher_family")).length,
      possibleSyndicationClusters: candidates.reduce((sum, item) => sum + item.possibleSyndicationClusters.length, 0),
      possibleSyndicatedEvidenceCopies: candidates.reduce((sum, item) => sum + item.possibleSyndicatedEvidenceCopies, 0)
    },
    candidates,
    evidenceRows
  };
}

export function toReviewCsv(audit) {
  const columns = [
    "candidate_id", "candidate_label", "category", "locale", "domain", "lang",
    "match_type", "matched_aliases", "context", "url", "sample_hour", "publisher_family", "possible_syndication_cluster",
    "relevance_assessment", "entity_resolution_assessment", "notes"
  ];
  const cell = value => '"' + String(value ?? "").replaceAll('"', '""') + '"';
  const rows = audit.evidenceRows.map(item => [
    item.candidateId, item.candidateLabel, item.category, item.locale, item.domain,
    item.lang, item.matchType, item.aliasMatches.join(" | "), item.context, item.url,
    item.sampleHour, item.publisherFamily, item.possibleSyndicationCluster, item.relevanceAssessment, item.entityResolutionAssessment, item.notes
  ].map(cell).join(","));
  return [columns.join(","), ...rows].join("\n") + "\n";
}

export function toReviewMarkdown(audit) {
  const lines = [
    "# Web NGrams evidence review",
    "",
    `- Generated: ${audit.generatedAt ?? "unknown"}`,
    `- Sampling: ${audit.sampling.status}; ${audit.sampling.successfulSampleHours}/${audit.sampling.sampleHours} successful hourly samples`,
    `- Candidates: ${audit.summary.candidateCount}`,
    `- Evidence rows: ${audit.summary.evidenceRows}`,
    `- Candidates with possible syndication: ${audit.summary.candidatesWithPossibleSyndication}`,
    `- Possible syndication clusters: ${audit.summary.possibleSyndicationClusters}`,
    `- Possible duplicate copies in the retained sample: ${audit.summary.possibleSyndicatedEvidenceCopies}`,
    `- Candidates concentrated in one publisher family: ${audit.summary.candidatesWithPublisherFamilyConcentration}`,
    "",
    "## How to use this report",
    "",
    "- Review each context snippet and open the URL when needed. Decide whether the mention refers to the intended candidate and whether the article is substantively about it.",
    "- Treat host and publisher-family concentration as diagnostics of this capped evidence sample only; they are not measures of the complete source distribution.",
    "- A possible syndication cluster marks the same distinctive URL path and context snippet across multiple hosts. Review it as a likely copy/republication signal, not as confirmed duplication or publisher independence.",
    "- Record decisions in the CSV columns `relevance_assessment`, `entity_resolution_assessment` and `notes`.",
    "- Do not convert these diagnostics into prices, league points, or automatic exclusions.",
    "",
    "## Candidate diagnostics",
    "",
    "| Candidate | Unique articles | Evidence | Hosts | Publisher families | Top host share | Top family share | Syndication clusters | Languages | Flags |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---|"
  ];
  for (const item of audit.candidates) {
    lines.push(`| ${item.label.replaceAll("|", "\\|")} | ${item.uniqueArticles} | ${item.evidenceCount} | ${item.domainCount} | ${item.publisherFamilyCount} | ${(item.topDomainShare * 100).toFixed(0)}% | ${(item.topPublisherFamilyShare * 100).toFixed(0)}% | ${item.possibleSyndicationClusters.length} | ${Object.keys(item.languageCounts).length} | ${item.qualityFlags.join(", ") || "—"} |`);
  }
  lines.push(
    "",
    "## Limitations",
    "",
    audit.interpretation.limitation,
    audit.interpretation.headlineAvailability,
    audit.interpretation.syndicationHeuristic,
    audit.interpretation.publisherFamilyHeuristic,
    "The report is a review worksheet, not a validated popularity index."
  );
  return lines.join("\n") + "\n";
}
