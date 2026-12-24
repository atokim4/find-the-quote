import assert from "node:assert/strict";
import { test } from "node:test";
import { AIM, cut, MAX_PASSAGES, parseTranscript } from "../web/src/parse.ts";
import { SAMPLES } from "../web/src/samples.ts";

/** Speaker, time and text only; the question that belongs to a passage has its own test. */
const read = (text: string) => parseTranscript(text).map(({ speaker, said_at, body }) => ({ speaker, said_at, body }));

test("name and time in front of each turn", () => {
  const p = read("[00:12] Ann: Hello there.\n(1:02:03) Bo: Hi.\nstill me\nAnn (00:20): Good.");
  assert.deepEqual(p, [
    { speaker: "Ann", said_at: "00:12", body: "Hello there." },
    { speaker: "Bo", said_at: "1:02:03", body: "Hi. still me" },
    { speaker: "Ann", said_at: "00:20", body: "Good." },
  ]);
});
test("a sentence with a colon is not a speaker", () => {
  assert.deepEqual(read("Ann: I thought about it.\nThe truth is: I left.\nAnn: Yes."), [{ speaker: "Ann", said_at: null, body: "I thought about it. The truth is: I left. Yes." }]);
});
test("header lines, as Otter writes them", () => {
  assert.deepEqual(read("Speaker 1  0:03\nWelcome back.\n\nSpeaker 2  0:07\nThanks."), [{ speaker: "Speaker 1", said_at: "0:03", body: "Welcome back." }, { speaker: "Speaker 2", said_at: "0:07", body: "Thanks." }]);
});
test("a name alone on its line", () => {
  assert.deepEqual(read("Ann:\nHello.\n\nBo:\nHi."), [{ speaker: "Ann", said_at: null, body: "Hello." }, { speaker: "Bo", said_at: null, body: "Hi." }]);
});
test("subtitles: cue numbers and times go, cut sentences are joined", () => {
  const srt = "1\n00:00:01,000 --> 00:00:03,000\nI left the job\n\n2\n00:00:03,000 --> 00:00:05,000\nin the spring.\n";
  assert.deepEqual(read(srt), [{ speaker: null, said_at: "00:00:01", body: "I left the job in the spring." }]);
  assert.equal(parseTranscript(`WEBVTT\n\n00:01.000 --> 00:03.000\n<v Ann>Hello`)[0]!.body, "Hello");
});
test("plain paragraphs stay apart", () => {
  assert.deepEqual(read("One thought.\nSame thought.\n\nAnother.").map((p) => p.body), ["One thought. Same thought.", "Another."]);
});
test("long turns are cut at sentence ends, and no text is lost", () => {
  const text = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  const parts = cut(text);
  assert.ok(parts.every((p) => p.length <= AIM && p.endsWith(".")));
  assert.equal(parts.join(" "), text);
  assert.equal(cut("x".repeat(2000)).join(""), "x".repeat(2000));
});
test("nothing in, nothing out", () => assert.deepEqual(parseTranscript(" \n\n"), []));
test("a short question goes with its answer; other turns stay as they are", () => {
  const p = parseTranscript("Host: And the money?\nMaren: I earn less.\nHost: Good to know.\nMaren: Is it?");
  assert.deepEqual(p.map((x) => [x.speaker, x.body, x.asked, x.asked_by]), [["Maren", "I earn less.", "And the money?", "Host"], ["Host", "Good to know.", null, null], ["Maren", "Is it?", null, null]]);
});
test("both samples fit the Free plan with credits to spare", () => {
  for (const s of SAMPLES) {
    const p = parseTranscript(s.text);
    assert.ok(p.length >= 8 && p.length <= MAX_PASSAGES && p.every((x) => x.speaker && x.said_at), `${p.length}`);
  }
});
