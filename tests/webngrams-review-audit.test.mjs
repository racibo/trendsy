import test from "node:test";
import assert from "node:assert/strict";
import { createWebNgramsReviewAudit, toReviewCsv, toReviewMarkdown } from "../scripts/webngrams-review-audit-utils.mjs";

function snapshot() {
  return {
    source: "GDELT Web News NGrams 3.0",
    generatedAt: "2026-11-11T11:00:00.000Z",
    sampling: { status: "COMPLETE", sampleHours: 24, successfulSampleHours: 24 },
    results: [{
      id: "person-example",
      label: "Example Person",
      category: "people",
      locale: "global",
      matchedRecords: 100,
      uniqueArticles: 3,
      multiwordPhraseMatchedRecords: 100,
      contextFilteredMatchedRecords: 0,
      evidence: [
        { url: "https://www.example.com/a", lang: "en", matchType: "multiword_phrase", aliasMatches: ["Example Person"], context: "Example Person spoke today", sampleHour: "2026-11-11T01:00:00Z" },
        { url: "https://example.com/b", lang: "en", matchType: "multiword_phrase", aliasMatches: ["Example Person"], context: "A second mention", sampleHour: "2026-11-11T02:00:00Z" },
        { url: "https://other.test/c", lang: "fr", matchType: "multiword_phrase", aliasMatches: ["Example Person"], context: "Un troisième contexte", sampleHour: "2026-11-11T03:00:00Z" },
        { url: "javascript:alert(1)", lang: "en", context: "unsafe" },
        { url: "https://example.com/a", lang: "en", context: "duplicate URL" }
      ]
    }]
  };
}

test("builds a review worksheet with sample-only source concentration diagnostics", () => {
  const audit = createWebNgramsReviewAudit(snapshot());
  const candidate = audit.candidates[0];
  assert.equal(audit.summary.evidenceRows, 4);
  assert.equal(candidate.domainCount, 2);
  assert.equal(candidate.domainCounts["example.com"], 3);
  assert.equal(candidate.topDomain, "example.com");
  assert.equal(candidate.topDomainShare, 0.75);
  assert.equal(candidate.topThreeDomainShare, 1);
  assert.equal(candidate.publisherFamilyCount, 2);
  assert.equal(candidate.topPublisherFamily, "example.com");
  assert.equal(candidate.topPublisherFamilyShare, 0.75);
  assert.ok(candidate.qualityFlags.includes("evidence_sample_concentrated_in_one_domain"));
  assert.equal(candidate.evidence[0].relevanceAssessment, "");
  assert.equal(candidate.evidence[0].entityResolutionAssessment, "");
  assert.match(audit.interpretation.limitation, /capped evidence sample/);
});

test("exports a usable CSV with blank human assessment fields and a concise Markdown report", () => {
  const audit = createWebNgramsReviewAudit(snapshot());
  const csv = toReviewCsv(audit);
  const markdown = toReviewMarkdown(audit);
  assert.match(csv, /publisher_family,possible_syndication_cluster,relevance_assessment/);
  assert.match(csv, /Example Person/);
  assert.match(markdown, /Candidate diagnostics/);
  assert.match(markdown, /Top host share/);
  assert.match(markdown, /Top family share/);
  assert.match(markdown, /not a validated popularity index/);
});

test("rejects snapshots without candidate results", () => {
  assert.throws(() => createWebNgramsReviewAudit({ results: [] }), /no candidate results/);
});

test("flags possible syndicated copies when long URL paths and context snippets match across hosts", () => {
  const data = snapshot();
  const context = 'Full list of nominees. Taylor Swift is "blown away" after earning her latest Golden Globe';
  const path = "/content/2026-12-08-taylor-swift-reacts-to-golden-globe-nomination-blown-away/";
  data.results[0].uniqueArticles = 3;
  data.results[0].evidence = [
    { url: "https://magic107.iheart.com" + path, lang: "en", matchType: "multiword_phrase", aliasMatches: ["Taylor Swift"], context },
    { url: "https://z107fm.iheart.com" + path, lang: "en", matchType: "multiword_phrase", aliasMatches: ["Taylor Swift"], context },
    { url: "https://independent.example/story-with-a-different-slug", lang: "en", matchType: "multiword_phrase", aliasMatches: ["Taylor Swift"], context: "An unrelated article with a sufficiently long context snippet." }
  ];

  const audit = createWebNgramsReviewAudit(data);
  const candidate = audit.candidates[0];
  assert.equal(audit.schemaVersion, 3);
  assert.equal(candidate.possibleSyndicationClusters.length, 1);
  assert.equal(candidate.possibleSyndicationClusters[0].copyCount, 2);
  assert.equal(candidate.possibleSyndicationClusters[0].hostCount, 2);
  assert.equal(candidate.possibleSyndicatedEvidenceCopies, 1);
  assert.equal(candidate.evidence[0].possibleSyndicationCluster, "S1");
  assert.equal(candidate.evidence[1].possibleSyndicationCluster, "S1");
  assert.equal(candidate.evidence[2].possibleSyndicationCluster, null);
  assert.ok(candidate.qualityFlags.includes("possible_syndicated_evidence_detected"));
  assert.equal(audit.summary.possibleSyndicationClusters, 1);
  assert.equal(audit.summary.possibleSyndicatedEvidenceCopies, 1);
});

test("does not flag same-path copies when context snippets differ", () => {
  const data = snapshot();
  const path = "/content/2026-12-08-example-person-story-with-distinctive-slug/";
  data.results[0].evidence = [
    { url: "https://one.example" + path, context: "A first substantial article context snippet about Example Person." },
    { url: "https://two.example" + path, context: "A completely different substantial context snippet about another subject." }
  ];
  const audit = createWebNgramsReviewAudit(data);
  assert.equal(audit.candidates[0].possibleSyndicationClusters.length, 0);
});

test("groups subdomains into approximate publisher families without merging separate country domains", () => {
  const data = snapshot();
  const context = "A sufficiently long context snippet for publisher family grouping.";
  data.results[0].evidence = [
    { url: "https://magic107.iheart.com/content/story-with-a-long-distinctive-slug", context },
    { url: "https://z107fm.iheart.com/content/story-with-a-long-distinctive-slug", context },
    { url: "https://www.northwaleschronicle.co.uk/news/story-with-a-long-distinctive-slug", context },
    { url: "https://www.thenorthernecho.co.uk/news/story-with-a-long-distinctive-slug", context }
  ];

  const audit = createWebNgramsReviewAudit(data);
  const candidate = audit.candidates[0];
  assert.equal(candidate.domainCount, 4);
  assert.equal(candidate.publisherFamilyCount, 3);
  assert.equal(candidate.publisherFamilyCounts["iheart.com"], 2);
  assert.equal(candidate.publisherFamilyCounts["northwaleschronicle.co.uk"], 1);
  assert.equal(candidate.publisherFamilyCounts["thenorthernecho.co.uk"], 1);
  assert.equal(candidate.topPublisherFamily, "iheart.com");
  assert.equal(candidate.topPublisherFamilyShare, 0.5);
  assert.ok(candidate.qualityFlags.includes("evidence_sample_concentrated_in_one_publisher_family"));
  assert.match(audit.interpretation.publisherFamilyHeuristic, /not a full Public Suffix List/);
});

test("groups subdomains into approximate publisher families without merging separate country domains", () => {
  const data = snapshot();
  const context = "A sufficiently long context snippet for publisher family grouping.";
  data.results[0].evidence = [
    { url: "https://magic107.iheart.com/content/story-with-a-long-distinctive-slug", context },
    { url: "https://z107fm.iheart.com/content/story-with-a-long-distinctive-slug", context },
    { url: "https://www.northwaleschronicle.co.uk/news/story-with-a-long-distinctive-slug", context },
    { url: "https://www.thenorthernecho.co.uk/news/story-with-a-long-distinctive-slug", context }
  ];

  const audit = createWebNgramsReviewAudit(data);
  const candidate = audit.candidates[0];
  assert.equal(candidate.domainCount, 4);
  assert.equal(candidate.publisherFamilyCount, 3);
  assert.equal(candidate.publisherFamilyCounts["iheart.com"], 2);
  assert.equal(candidate.publisherFamilyCounts["northwaleschronicle.co.uk"], 1);
  assert.equal(candidate.publisherFamilyCounts["thenorthernecho.co.uk"], 1);
  assert.equal(candidate.topPublisherFamily, "iheart.com");
  assert.equal(candidate.topPublisherFamilyShare, 0.5);
  assert.ok(candidate.qualityFlags.includes("evidence_sample_concentrated_in_one_publisher_family"));
  assert.match(audit.interpretation.publisherFamilyHeuristic, /not a full Public Suffix List/);
});
