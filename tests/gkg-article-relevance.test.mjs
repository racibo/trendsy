import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRelevanceQueries,
  normalizeArticleUrl,
  scoreHeadline,
  summarizeArticleResults,
  selectDailyCandidateBatch
} from "../scripts/gkg-article-relevance-utils.mjs";

test("builds exact phrase and proximity query for multi-token candidates", () => {
  assert.deepEqual(buildRelevanceQueries("Donald Trump"), {
    exactPhrase: '"Donald Trump"',
    repeatedToken: "donald",
    contextOperator: "near10",
    repeatQuery: '"Donald Trump" near10:"donald trump"'
  });
});

test("rejects an empty candidate name", () => {
  assert.throws(() => buildRelevanceQueries("  "), /Candidate name is required/);
});

test("normalizes article URLs for evidence matching", () => {
  assert.equal(
    normalizeArticleUrl("https://WWW.Example.com/story/?utm_source=x#top"),
    "https://example.com/story"
  );
  assert.equal(normalizeArticleUrl("not a URL"), null);
});

test("scores headline token coverage without making a relevance decision", () => {
  assert.deepEqual(scoreHeadline("New York City", "New York mayor visits Albany"), {
    exactPhraseInHeadline: false,
    matchedCandidateTokens: ["new", "york"],
    tokenCoverage: 0.6667
  });
});

test("matches GKG evidence URLs and leaves human assessment blank", () => {
  const result = summarizeArticleResults(
    "Donald Trump",
    ["https://www.example.com/story?ref=gkg"],
    [{ url: "https://example.com/story", title: "Donald Trump speaks", domain: "example.com" }],
    []
  );
  assert.equal(result.exactPhrase.gkgEvidenceUrlMatches, 1);
  assert.equal(result.exactPhrase.headlineExactPhraseCount, 1);
  assert.equal(result.manualAssessment.headlineFocus, null);
});


test("uses a repeated-token filter for ambiguous single-token candidates", () => {
  assert.deepEqual(buildRelevanceQueries("Paris"), {
    exactPhrase: '"Paris"',
    repeatedToken: "paris",
    contextOperator: "repeat3",
    repeatQuery: '"Paris" repeat3:"paris"'
  });
});

test("rotates relevance checks through the candidate pool by UTC day", () => {
  const candidates = Array.from({ length: 10 }, (_, index) => ({ name: "candidate-" + index }));
  const first = selectDailyCandidateBatch(candidates, 4, 0);
  const second = selectDailyCandidateBatch(candidates, 4, 1);
  const third = selectDailyCandidateBatch(candidates, 4, 2);
  const nextCycle = selectDailyCandidateBatch(candidates, 4, 3);

  assert.deepEqual(first.candidates.map(item => item.name), ["candidate-0", "candidate-1", "candidate-2", "candidate-3"]);
  assert.deepEqual(second.candidates.map(item => item.name), ["candidate-4", "candidate-5", "candidate-6", "candidate-7"]);
  assert.deepEqual(third.candidates.map(item => item.name), ["candidate-8", "candidate-9"]);
  assert.deepEqual(nextCycle.candidates.map(item => item.name), ["candidate-0", "candidate-1", "candidate-2", "candidate-3"]);
  assert.equal(first.batchCount, 3);
});

test("rejects invalid relevance batch settings", () => {
  assert.throws(() => selectDailyCandidateBatch([{ name: "one" }], 0, 0), /batchSize/);
  assert.throws(() => selectDailyCandidateBatch([{ name: "one" }], 1, -1), /utcDayIndex/);
});
