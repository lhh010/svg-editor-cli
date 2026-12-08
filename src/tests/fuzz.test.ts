import { KernelRegistries } from "../kernel/Registries";
import { createApp, activateBuiltins, activatePlugin } from "../host/Assembly";
import { SvgWriter } from "../io/SvgWriter";
import { Shape } from "../shapes/Shape";
import { Group } from "../shapes/Group";
import pluginStats from "../../plugins/plugin-cmd-stats";
import pluginDir from "../../plugins/plugin-cmd-dir";
import pluginBox from "../../plugins/plugin-shape-box";
import pluginBoxLabel from "../../plugins/plugin-decorator-box-label";
import pluginDecoratorStar from "../../plugins/plugin-decorator-star";

/**
 * 性质测试：随机命令序列下校验三条不变量。
 *  1) 全树 id 唯一；2) 父子关系双向一致；3) undo 后文档与执行前逐字节一致，redo 后与执行后一致。
 * 这类检查正是交叉实测抓到 double-reverse 的那类性质。
 */

let failed = 0;
const problems: string[] = [];

function fail(msg: string): void {
  failed++;
  problems.push(msg);
}

function walk(shapes: readonly Shape[], f: (s: Shape) => void): void {
  for (const s of shapes) {
    f(s);
    if (s instanceof Group) walk(s.children, f);
  }
}

function serialize(app: ReturnType<typeof createApp>): string {
  return new SvgWriter().serialize(app.editor.requireDocument());
}

// 简单可复现 PRNG
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const IDS = "abcdefghij";

async function runFuzz(seed: number, steps: number, withPlugins: boolean): Promise<void> {
  const rng = makeRng(seed);
  const registries = new KernelRegistries();
  activateBuiltins(registries);
  const app = createApp(registries);
  if (withPlugins) {
    for (const p of [pluginStats, pluginDir, pluginBox, pluginBoxLabel, pluginDecoratorStar]) {
      activatePlugin(registries, p);
    }
  }
  const d = app.dispatcher;
  const pick = <T>(xs: T[]): T => xs[Math.floor(rng() * xs.length)];
  const usedIds: string[] = [];

  const out = await d.handle("init 500 400");
  void out;

  for (let step = 0; step < steps; step++) {
    // 收集当前可用 id 与容器
    const doc = app.editor.requireDocument();
    const ids: string[] = [];
    const containers: string[] = [];
    walk(doc.root.children, (s) => {
      ids.push(s.id);
      if (s instanceof Group) containers.push(s.id);
    });

    // 生成一条编辑命令
    const kind = rng();
    let cmd = "";
    let expectError = false;
    const nid = IDS[step % IDS.length] + (step - (step % IDS.length));
    if (kind < 0.3) {
      const types: Array<[string, string]> = withPlugins
        ? [["rect", "0 0 20 10 red"], ["circle", "10 10 5 blue"], ["line", "0 0 10 10 black"], ["text", '5 5 "t"'], ["g", ""], ["box", '5 5 30 20 "B"']]
        : [["rect", "0 0 20 10 red"], ["circle", "10 10 5 blue"], ["line", "0 0 10 10 black"], ["text", '5 5 "t"'], ["g", ""]];
      const [ty, params] = pick(types);
      const fresh = nid + "x" + step;
      const inClause = containers.length > 0 && rng() < 0.4 ? " in " + pick(containers) : "";
      cmd = "create " + ty + " " + fresh + (params.length > 0 ? " " + params : "") + inClause;
      usedIds.push(fresh);
    } else if (kind < 0.45 && ids.length > 0) {
      cmd = "move " + pick(ids) + " 3 4";
    } else if (kind < 0.55 && ids.length > 0) {
      cmd = "scale " + pick(ids) + " 1.5";
    } else if (kind < 0.7 && ids.length > 0) {
      const attrs = ["fill red", "stroke blue", "stroke-width 2"];
      cmd = "set " + pick(ids) + " " + pick(attrs);
    } else if (kind < 0.8 && ids.length >= 2) {
      cmd = "group gg" + step + " " + pick(ids) + " " + pick(ids);
      expectError = true; // 可能含祖孙对，允许失败
    } else if (kind < 0.88 && containers.length > 0) {
      cmd = "ungroup " + pick(containers);
      expectError = true; // 顶层/复合拒绝，允许失败
    } else if (kind < 0.95 && containers.length > 0 && ids.length > 0) {
      cmd = "addto " + pick(containers) + " " + pick(ids);
      expectError = true;
    } else if (ids.length > 0) {
      cmd = rng() < 0.5 ? "front " + pick(ids) : "back " + pick(ids);
    }
    if (cmd.length === 0) continue;

    const before = serialize(app);
    let result: string[];
    let threw = false;
    try {
      result = await d.handle(cmd);
    } catch {
      threw = true;
      result = [];
    }
    // 不变量 1+2：id 唯一、父子一致（失败命令也不得破坏）
    const seen = new Set<string>();
    const doc2 = app.editor.requireDocument();
    walk(doc2.root.children, (s) => {
      if (seen.has(s.id)) fail("seed=" + seed + " step=" + step + " duplicate id after \"" + cmd + "\": " + s.id);
      seen.add(s.id);
      if (s.parent !== null) {
        const siblings = s.parent.children;
        if (siblings.indexOf(s) < 0) fail("seed=" + seed + " step=" + step + " orphan parent link: " + s.id);
      }
    });
    doc2.root.children.forEach((s) => {
      if (s.parent !== null) fail("seed=" + seed + " root child has parent: " + s.id);
    });

    if (threw) continue; // 失败命令：状态不变已由 id/父子校验覆盖
    if (expectError && result.join("").startsWith("error")) continue;

    // 不变量 3：undo / redo 往返
    const after = serialize(app);
    let undoMsg: string[];
    try {
      undoMsg = await d.handle("undo");
    } catch (e) {
      undoMsg = ["error: " + (e instanceof Error ? e.message : String(e))];
    }
    if (undoMsg[0].startsWith("error:")) {
      fail("seed=" + seed + " step=" + step + " undo failed after \"" + cmd + "\": " + undoMsg[0]);
      continue;
    }
    const undone = serialize(app);
    if (undone !== before) {
      fail("seed=" + seed + " step=" + step + " undo mismatch after \"" + cmd + "\"");
      continue;
    }
    const redoMsg = await d.handle("redo").catch(() => ["error"]);
    if (redoMsg[0].startsWith("error:")) {
      fail("seed=" + seed + " step=" + step + " redo failed after \"" + cmd + "\"");
      continue;
    }
    const redone = serialize(app);
    if (redone !== after) {
      fail("seed=" + seed + " step=" + step + " redo mismatch after \"" + cmd + "\"");
    }
  }
}

export async function runFuzzTests(): Promise<void> {
  const configs: Array<[number, number, boolean, string]> = [
    [42, 60, false, "bare"],
    [7, 60, true, "plugins"],
    [12345, 80, true, "plugins-long"],
    [999, 40, false, "bare-2"],
  ];
  for (const [seed, steps, withPlugins, label] of configs) {
    await runFuzz(seed, steps, withPlugins);
    console.log("fuzz " + label + " done, problems so far: " + failed);
  }
  console.log("fuzz suite: problems " + failed);
  if (problems.length > 0) console.log(problems.slice(0, 12).join("\n"));
  if (failed > 0) process.exitCode = 1;
}


export async function runScenarioTests(): Promise<void> {
  // 对抗场景：delete -> 同 id 重建 -> undo 链（LIFO 保证 id 复用被先撤销）
  const mk = (): ReturnType<typeof createApp> => {
    const r = new KernelRegistries();
    activateBuiltins(r);
    return createApp(r);
  };
  const go = async (app: ReturnType<typeof createApp>, cs: string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const c of cs) {
      try { out.push(...(await app.dispatcher.handle(c))); }
      catch (e) { out.push("error: " + (e instanceof Error ? e.message : String(e))); }
    }
    return out;
  };
  const s1 = await go(mk(), [
    "init 100 100", "create rect a 0 0 5 5", "delete a", "create rect a 1 1 5 5",
    "undo", "tree", "undo", "tree",
  ]);
  if (s1[6] !== "rect#a restored onto canvas") fail("scenario1 restore message");
  if (!s1[8].endsWith("rect#a     x=0 y=0 w=5 h=5")) fail("scenario1 restored geometry");

  const s2 = await go(mk(), [
    "init 100 100", "create g g1", "create rect x 0 0 5 5 in g1", "delete g1",
    "create rect x 1 1 5 5", "move x 1 0", "undo", "undo", "undo", "tree",
  ]);
  if (!s2[10].includes("g#g1")) fail("scenario2 group restored");
  if (!s2[11].includes("rect#x  x=0 y=0 w=5 h=5")) fail("scenario2 child restored");
  console.log("scenario tests done, problems: " + failed);
}

