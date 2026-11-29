import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "clones.mjs");

const totalFunction = (name) => `export function ${name}(items, taxRate) {
  let subtotal = 0;
  for (const item of items) {
    if (item.quantity <= 0) {
      throw new Error("invalid quantity for " + item.name);
    }
    subtotal += item.price * item.quantity;
  }
  const tax = subtotal * taxRate;
  const shipping = subtotal > 100 ? 0 : 9.99;
  return { subtotal, tax, shipping, total: subtotal + tax + shipping };
}
`;

const reportFunction = (name) => `export function ${name}(rows) {
  const lines = [];
  for (const row of rows) {
    if (!row.visible) {
      continue;
    }
    lines.push([row.id, row.label, row.amount.toFixed(2)].join(";"));
  }
  lines.sort();
  return ["id;label;amount", ...lines].join("\\n");
}
`;

const pythonFunction = (name) => `def ${name}(records, limit):
    kept = []
    for record in records:
        if record["size"] > limit:
            continue
        kept.append((record["id"], record["name"], record["size"]))
    kept.sort(key=lambda entry: entry[2])
    return [entry[0] for entry in kept if entry[1] is not None]
`;

// totalFunction with every local name changed: jscpd matches it by syntax tree.
const renamedTotalFunction = `export function quoteSum(lines, vat) {
  let net = 0;
  for (const line of lines) {
    if (line.count <= 0) {
      throw new Error("invalid quantity for " + line.label);
    }
    net += line.cost * line.count;
  }
  const levy = net * vat;
  const postage = net > 100 ? 0 : 9.99;
  return { net, levy, postage, total: net + levy + postage };
}
`;

// With `extra`, one line is inserted mid-block: jscpd merges the token clones around it.
const setupFunction = (name, extra) => `export function ${name}(config) {
  const server = createServer(config.port);
  server.use(logger("combined"));
  server.use(bodyParser.json());
  server.use(cors({ origin: config.origin }));
  server.use(rateLimit({ windowMs: 60000, max: 100 }));
${extra ? `  ${extra}\n` : ""}  server.use(helmet());
  server.use(compression());
  server.use(session({ secret: config.secret }));
  server.use(passport.initialize());
  server.use(passport.session());
  return server;
}
`;

// A test whose setup builds a cart, with the item prices as given.
const cartTest = (prices = [2.5, 12, 30]) => `import { test } from "node:test";
import assert from "node:assert/strict";
import { cartTotal } from "../src/cart.js";

test("a cart under the free shipping limit pays shipping", () => {
  const items = [
    { name: "pen", price: ${prices[0]}, quantity: 4 },
    { name: "book", price: ${prices[1]}, quantity: 1 },
    { name: "bag", price: ${prices[2]}, quantity: 2 },
  ];
  const taxRate = 0.2;
  const result = cartTotal(items, taxRate);
  assert.equal(result.subtotal, 82);
  assert.equal(result.tax, 16.4);
  assert.equal(result.shipping, 9.99);
  assert.equal(result.total, 108.39);
});
`;

// cartTest with every name changed. jscpd leaves test files out of its
// syntax-tree matching, so only a scan with names normalized finds this copy.
const basketTest = `import { test } from "node:test";
import assert from "node:assert/strict";
import { quoteSum } from "../src/basket.js";

test("a basket under the free postage limit pays postage", () => {
  const lines = [
    { label: "pen", cost: 2.5, count: 4 },
    { label: "book", cost: 12, count: 1 },
    { label: "bag", cost: 30, count: 2 },
  ];
  const vat = 0.2;
  const quote = quoteSum(lines, vat);
  assert.equal(quote.net, 82);
  assert.equal(quote.levy, 16.4);
  assert.equal(quote.postage, 9.99);
  assert.equal(quote.total, 108.39);
});
`;

// Top-level code that sets up a server and then its routes, under the given
// names. `between` separates the two blocks with lines that differ.
const serverModule = (app, settings, between) => `const ${app} = createApp(${settings}.port);
${app}.use(logger("combined"));
${app}.use(bodyParser.json());
${app}.use(cors({ origin: ${settings}.origin }));
${app}.use(rateLimit({ windowMs: 60000, max: 100 }));
${app}.use(helmet());
${app}.use(compression());
${app}.use(session({ secret: ${settings}.secret }));
${app}.use(passport.initialize());
${app}.use(passport.session());
${between}
${app}.get("/health", (req, res) => res.send("ok"));
${app}.get("/version", (req, res) => res.send(${settings}.version));
${app}.post("/orders", (req, res) => res.status(201).send(createOrder(req.body)));
${app}.delete("/orders/:id", (req, res) => res.send(cancelOrder(req.params.id)));
${app}.listen(${settings}.port);
export default ${app};
`;

const SERVER_FIXTURE = {
  "src/server_a.js": serverModule("app", "settings", "logStartup(settings);\nconst startedAt = Date.now();"),
  "src/server_b.js": serverModule("api", "options", 'if (options.verbose) printBanner();\ntrackBoot("api", 2);'),
};

// Two setup functions that differ by one inserted line: one gap clone.
const GAP_FIXTURE = {
  "src/setup_a.js": setupFunction("setupA"),
  "src/setup_b.js": setupFunction("setupB", "server.use(metrics(config.metricsPath));"),
};

// A TypeScript class, with a decorator on its first method when one is given.
const priceController = (decorator) => `export class PriceController {
  constructor(private readonly repository: PriceRepository, private readonly clock: Clock) {}
${decorator ? `  ${decorator}\n` : ""}  current(sku: string): number {
    const entry = this.repository.find(sku);
    if (!entry) {
      throw new Error("unknown sku " + sku);
    }
    const now = this.clock.now();
    const active = entry.prices.filter((p) => p.from <= now && now < p.until);
    return active.length > 0 ? active[0].amount : entry.fallback;
  }
  history(sku: string): number[] {
    const entry = this.repository.find(sku);
    return entry ? entry.prices.map((p) => p.amount) : [];
  }
}
`;


const clonesIn = (families) => families.reduce((sum, family) => sum + family.clones.length, 0);

// The clones of this kind that the families hold between these two files, in either order.
const clonesBetween = (families, kind, paths) =>
  families
    .flatMap((family) => family.clones)
    .filter((clone) => clone.kind === kind && clone.sides.map((side) => side.path).sort().join() === [...paths].sort().join());

const hasClone = (families, kind, paths) => clonesBetween(families, kind, paths).length > 0;

function configBody(source, config) {
  if (source === "package.json") return { name: "fixture", jscpd: config };
  return config;
}

export {
  SCRIPT, totalFunction, reportFunction, renamedTotalFunction, cartTest,
  basketTest, serverModule, SERVER_FIXTURE, GAP_FIXTURE, priceController,
  clonesIn, clonesBetween, hasClone, configBody,
};

export function createFixture() {
  let repo;
  let base;

  function git(...args) {
    return execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
      { cwd: repo, encoding: "utf8" },
    ).trim();
  }

  function write(path, content) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }

  function writeAll(t, files) {
    t.after(() => Object.keys(files).forEach((path) => rmSync(join(repo, path), { force: true })));
    Object.entries(files).forEach(([path, content]) => write(path, content));
  }

  function run(args = [], { cwd = repo, script = SCRIPT, env = process.env } = {}) {
    const result = spawnSync("node", [script, ...args], { cwd, env, encoding: "utf8" });
    return { ...result, summary: result.status === 0 ? JSON.parse(result.stdout) : null };
  }

  function setup() {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "clones-fixture-")));
    git("init", "--quiet", "--initial-branch", "main");
    write("src/invoice.js", totalFunction("invoiceTotal"));
    write("legacy/export_a.js", reportFunction("exportA"));
    write("legacy/export_b.js", reportFunction("exportB"));
    write("tools/sync_a.py", pythonFunction("sync_a"));
    write("tools/sync_b.py", pythonFunction("sync_b"));
    git("add", "--all");
    git("commit", "--quiet", "--message", "base");
    base = git("rev-parse", "HEAD");
    git("switch", "--quiet", "--create", "change");
    write("src/order.js", totalFunction("orderTotal"));
    git("add", "--all");
    git("commit", "--quiet", "--message", "add order total");
    return { repo, base };
  }

  function cleanup() {
    if (repo) rmSync(repo, { recursive: true, force: true });
  }

  return { setup, cleanup, git, write, writeAll, run };
}
