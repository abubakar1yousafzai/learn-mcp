// A JSON file imported with Vite's ?raw suffix is its text, as a string
// (test/eval-set.test.ts reads evals/tool-choice.json this way and parses it
// with the eval set's own schema).
declare module "*.json?raw" {
  const text: string;
  export default text;
}
