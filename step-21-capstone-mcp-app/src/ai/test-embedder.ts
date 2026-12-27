// test-lexicon-v1: a stand-in "model" for unit tests and CI, as in the book
// (field guide F4). It is NOT a real embeddings model and knows nothing about
// language beyond the short word list below. It exists so tests can check the
// wiring (which company's passages come back, citations, the threshold,
// abstaining) with no network, no Cloudflare login and no cost, and get the
// same numbers on every run and every machine.
//
// How it works:
//   1. Split the text into lower-case words and drop very common ones.
//   2. A word in the CONCEPTS list adds weight to that concept's own number
//      (one of the first 64 of the 1,024), so words that mean the same thing
//      here ("refund", "return", "money") land on the same number. This is
//      the only "meaning" it has.
//   3. Any other word adds a smaller weight to a number chosen by hashing the
//      word (64 to 1,023), so the exact same word still matches itself.
//   4. Scale the list to length 1, as real models do.
//
// Its similarities are not bge-m3's: its threshold is set separately (0.3 in
// the book, against 0.5 to start for bge-m3), and the question set is run with
// the real model to measure real retrieval. Step 21: the concepts are
// Stockroom Inventory's (return rules and the stockroom catalog).
//
// Pure TypeScript with no Worker imports, so Node can run it too.
import { EMBEDDING_DIMENSIONS } from "./vectors.ts";

export const TEST_MODEL = "test-lexicon-v1";

// Each concept's words. Plurals are folded to the singular before lookup.
const CONCEPTS: string[][] = [
  // Return rules.
  ["return", "returned", "refund", "exchange", "exchanged", "swap", "back", "credit", "returnable"],
  ["damaged", "broken", "faulty", "defective", "smashed", "crushed", "dented", "leaking", "cracked"],
  ["day", "week", "month", "deadline", "within", "hour", "long", "time"],
  ["opened", "unopened", "sealed", "used", "packaging", "original"],
  ["fee", "charge", "restocking", "cost", "percent", "%"],
  ["photo", "picture", "proof", "evidence", "report", "reported", "notify", "tell"],
  ["wrong", "incorrect", "mistake", "mixed"],
  ["approval", "approve", "manager", "permission", "authorise", "authorize"],
  // The catalog.
  ["waterproof", "rain", "rainproof", "weatherproof", "water", "wet", "dry", "outdoor"],
  ["cold", "frozen", "chilled", "fridge", "freezer", "temperature", "insulated", "cooler", "ice"],
  ["clean", "cleaning", "cleaner", "mop", "wipe", "spill", "scrub", "disinfect", "dust"],
  ["glove", "hand", "nitrile", "latex"],
  ["ship", "shipping", "box", "carton", "parcel", "tape", "pack", "packing", "mailer", "wrap", "courier"],
  ["food", "takeaway", "cup", "lid", "coffee", "drink", "napkin", "container", "meal"],
  ["paper", "print", "printer", "label", "receipt", "sticker"],
  ["safety", "protect", "protective", "vest", "helmet", "goggle", "ppe", "visible", "reflective"],
  ["light", "lamp", "torch", "bulb", "led", "flashlight", "dark"],
];
const CONCEPT_OF = new Map<string, number>(CONCEPTS.flatMap((words, index) => words.map((word) => [word, index])));
const CONCEPT_SLOTS = 64;
const CONCEPT_WEIGHT = 1;
const WORD_WEIGHT = 0.5;

const STOP_WORDS = new Set(
  "a an the and or of to in on for at by is are be can may i we you our your it its this that with from any do does what how if".split(" "),
);

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9%-]+/g) ?? [])
    .filter((word) => !STOP_WORDS.has(word))
    .map((word) => (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word));
}

// FNV-1a: a tiny, fixed hash, so a word always lands on the same number.
function hash(word: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < word.length; index++) {
    value ^= word.charCodeAt(index);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of words(text)) {
    const concept = CONCEPT_OF.get(word);
    if (concept !== undefined) vector[concept] += CONCEPT_WEIGHT;
    vector[CONCEPT_SLOTS + (hash(word) % (EMBEDDING_DIMENSIONS - CONCEPT_SLOTS))] += WORD_WEIGHT;
  }
  const length = Math.hypot(...vector);
  // Text with no usable words still gets a valid (non-zero) vector, which is
  // far from every real passage, so a search with it abstains.
  if (length === 0) {
    vector[EMBEDDING_DIMENSIONS - 1] = 1;
    return vector;
  }
  return vector.map((value) => value / length);
}

export function testEmbedAll(texts: string[]): number[][] {
  return texts.map(testEmbed);
}
