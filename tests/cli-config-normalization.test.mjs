import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  cartTest, clonesBetween, configBody, createFixture, GAP_FIXTURE, hasClone,
  priceController, renamedTotalFunction, SERVER_FIXTURE,
} from "./cli-fixture.mjs";

const fixture = createFixture();
const { write, writeAll, run } = fixture;
let repo;

before(() => {
  ({ repo } = fixture.setup());
});
after(() => fixture.cleanup());

// With identifiers, literals or annotations normalized, jscpd 5.4.3 pairs each
// copy with one anchor, so a normalized copy that sorts first takes the place
// of an exact pair whose whole range it matches. In this fixture
// src/basket.js renames src/invoice.js, which src/order.js copies exactly,
// tests/bulk.test.js changes the prices of tests/cart.test.js and its exact
// copy, and src/a_controller.ts adds a decorator to two exact copies.
const NORMALIZATION_SETTINGS = [
  { ignoreIdentifiers: true },
  { "ignore-identifiers": true },
  { ignoreLiterals: true },
  { "ignore-literals": true },
  { ignoreAnnotations: true },
  { "ignore-annotations": true },
];

const NORMALIZATION_FIXTURE = {
  "src/basket.js": renamedTotalFunction,
  "tests/bulk.test.js": cartTest([3.5, 14, 35]),
  "tests/cart.test.js": cartTest(),
  "tests/copy.test.js": cartTest(),
  "src/a_controller.ts": priceController('@Get(":sku")'),
  "src/b_controller.ts": priceController(),
  "src/c_controller.ts": priceController(),
};

// Runs the review with an empty config in `source`, then with each setting in
// turn, asserts that no setting changes the summary, and returns that summary.
function assertSummaryUnchangedBy(t, source, settings) {
  t.after(() => rmSync(join(repo, source), { force: true }));
  write(source, JSON.stringify(configBody(source, {})));
  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);

  for (const setting of settings) {
    write(source, JSON.stringify(configBody(source, setting)));
    const withSetting = run();

    assert.equal(withSetting.status, 0, withSetting.stderr);
    assert.deepEqual(withSetting.summary, plain.summary, JSON.stringify(setting));
  }
  return plain.summary;
}

for (const source of [".jscpd.json", "package.json"]) {
  test(`identifier, literal and annotation settings in ${source} keep exact pairs exact`, (t) => {
    writeAll(t, NORMALIZATION_FIXTURE);

    const { families } = assertSummaryUnchangedBy(t, source, NORMALIZATION_SETTINGS);

    assert.ok(hasClone(families, "exact", ["src/invoice.js", "src/order.js"]));
    assert.ok(hasClone(families, "exact", ["tests/cart.test.js", "tests/copy.test.js"]));
    assert.ok(hasClone(families, "exact", ["src/b_controller.ts", "src/c_controller.ts"]));
  });
}

// A gap setting would merge the two renamed blocks of the server fixture into
// one similar clone, which the renamed scan's --kind renamed then drops. With
// no gap, the first scan would split the gap clone of the setup functions into
// two exact ones, and match the pair by syntax tree instead. Both spellings in
// one file fail a scan given that file with --config, so both are stripped.
for (const source of [".jscpd.json", "package.json"]) {
  test(`a gap setting in ${source}, in one spelling or both, leaves each scan's own gap`, (t) => {
    writeAll(t, { ...SERVER_FIXTURE, ...GAP_FIXTURE });

    const { families } = assertSummaryUnchangedBy(t, source, [
      { maxGapLines: 3 },
      { "max-gap-lines": 3 },
      { maxGapLines: 0, "max-gap-lines": 0 },
    ]);

    assert.equal(clonesBetween(families, "renamed", ["src/server_a.js", "src/server_b.js"]).length, 2);
    assert.deepEqual(
      clonesBetween(families, "similar", ["src/setup_a.js", "src/setup_b.js"]).map((clone) => clone.method),
      ["gap"],
    );
  });
}
