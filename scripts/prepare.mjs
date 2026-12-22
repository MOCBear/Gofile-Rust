#!/usr/bin/env node
// 为 Gofile-Rust 准备随包资源：
//   1. 从 Gofile-Core 源码目录交叉编译共享核心为 gofile-server 旁挂程序（externalBin）；
//   2. 下载并校验对应平台的官方 7-Zip 26.06；
//      - Linux/macOS：把 7zz 改名为 gofile-7zz 放进 binaries/，由 Tauri 作为
//        externalBin 分发（避免安装到 /usr/bin/7zz 时与系统 7-Zip 包冲突）；
//      - Windows：解压安装包，把 7z.exe 与 7z.dll 放进 resources/7zip/；
//   3. 把 Gofile-Rust 自身和 Gofile-Core 的许可证与第三方声明复制到
//      resources/licenses/。
//
// 用法：node scripts/prepare.mjs [--target <rust target triple>] [--core-source <dir>]
// Gofile-Core 源码目录优先级：--core-source > GOFILE_CORE_SOURCE 环境变量 >
// 并列目录 ../Gofile-Core。旧的 --gofile-source / GOFILE_SOURCE 仍兼容。
// 目标三元组缺省时使用当前 rustc 宿主目标。目标必须是 Tauri/rustc 的三元组。
// 下载文件缓存在 .cache/7zip/，可离线复用（校验摘要仍会执行）。

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcTauri = path.join(projectRoot, "src-tauri");
const binariesDir = path.join(srcTauri, "binaries");
const resourcesDir = path.join(srcTauri, "resources");
const cacheDir = path.join(projectRoot, ".cache", "7zip");
const defaultCoreSource = path.resolve(projectRoot, "..", "Gofile-Core");

const SEVENZIP_VERSION = "26.06";
const SEVENZIP_BASE_URL = `https://github.com/ip7z/7zip/releases/download/${SEVENZIP_VERSION}`;
/** Unix 旁挂程序（sidecar）名字；安装到 /usr/bin 时不占用通用的 7zz 文件名。 */
const SEVENZIP_SIDECAR = "gofile-7zz";

// sha256 取自 7-Zip 官方 GitHub Release 26.06 的资产摘要。
const SEVENZIP = {
  linuxX64: { file: "7z2606-linux-x64.tar.xz", sha256: "2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e" },
  linuxArm64: { file: "7z2606-linux-arm64.tar.xz", sha256: "edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627" },
  macArm64: { file: "7z2606-mac.tar.xz", sha256: "b6f17920b4240940461dac8ef4009891881ac44d2a5ead625ede2ec8472185dd" },
  macX64: { file: "7z2606-mac-x64.tar.xz", sha256: "3af68b124052da7fc2a246c96b0bea6a68bfee389baa788f4cead1a133445586" },
  windowsX64: { file: "7z2606-x64.exe", sha256: "9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec" },
  windowsArm64: { file: "7z2606-arm64.exe", sha256: "036a00d478ef81f4b4b85fb37b0f934d558341f3f51aa7d36d2a26454740e625" },
  win7zr: { file: "7zr.exe", sha256: "e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc" },
};

const TARGETS = {
  "aarch64-apple-darwin": { goos: "darwin", goarch: "arm64", sevenzip: SEVENZIP.macArm64, family: "unix" },
  "x86_64-apple-darwin": { goos: "darwin", goarch: "amd64", sevenzip: SEVENZIP.macX64, family: "unix" },
  "x86_64-unknown-linux-gnu": { goos: "linux", goarch: "amd64", sevenzip: SEVENZIP.linuxX64, family: "unix" },
  "aarch64-unknown-linux-gnu": { goos: "linux", goarch: "arm64", sevenzip: SEVENZIP.linuxArm64, family: "unix" },
  "x86_64-pc-windows-msvc": { goos: "windows", goarch: "amd64", sevenzip: SEVENZIP.windowsX64, family: "windows" },
  "aarch64-pc-windows-msvc": { goos: "windows", goarch: "arm64", sevenzip: SEVENZIP.windowsArm64, family: "windows" },
};

function fail(message) {
  console.error(`\nprepare failed: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let target = process.env.GOFILE_DESKTOP_TARGET || "";
  let coreSource = process.env.GOFILE_CORE_SOURCE || process.env.GOFILE_SOURCE || "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" || arg === "-t") {
      target = argv[i + 1] || "";
      i += 1;
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else if (arg === "--core-source" || arg === "--gofile-source") {
      coreSource = argv[i + 1] || "";
      i += 1;
    } else if (arg.startsWith("--core-source=")) {
      coreSource = arg.slice("--core-source=".length);
    } else if (arg.startsWith("--gofile-source=")) {
      coreSource = arg.slice("--gofile-source=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/prepare.mjs [--target <rust-target-triple>] [--core-source <dir>]",
      );
      process.exit(0);
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return { target: target.trim(), coreSource: coreSource.trim() };
}

function hostTarget() {
  const result = spawnSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" });
  if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  const verbose = spawnSync("rustc", ["-Vv"], { encoding: "utf8" });
  if (verbose.status === 0) {
    const match = /^host:\s*(\S+)\s*$/m.exec(verbose.stdout);
    if (match) return match[1];
  }
  fail("could not determine the Rust host target; pass --target <triple> explicitly");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) {
    fail(`failed to run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`${command} ${args.join(" ")} exited with status ${result.status}`);
  }
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function download(asset) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const destination = path.join(cacheDir, asset.file);
  if (fs.existsSync(destination) && sha256(destination) === asset.sha256) {
    console.log(`cache hit: ${asset.file}`);
    return destination;
  }
  const url = `${SEVENZIP_BASE_URL}/${asset.file}`;
  console.log(`downloading ${asset.file} ...`);
  let response;
  try {
    response = await fetch(url, { redirect: "follow" });
  } catch (error) {
    fail(`could not download ${url}: ${error.message}`);
  }
  if (!response.ok) {
    fail(`could not download ${url}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== asset.sha256) {
    fail(
      `checksum mismatch for ${asset.file}: expected ${asset.sha256}, got ${actual}. ` +
        "The download may be corrupted or the asset changed; refusing to bundle it.",
    );
  }
  const temporary = `${destination}.partial`;
  fs.writeFileSync(temporary, bytes);
  fs.renameSync(temporary, destination);
  return destination;
}

function walk(dir, visit) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, visit);
    else visit(full, entry.name);
  }
}

function findFile(dir, name) {
  let found = "";
  walk(dir, (full, base) => {
    if (!found && base.toLowerCase() === name.toLowerCase()) found = full;
  });
  return found;
}

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function commandAvailable(command) {
  const result = spawnSync(command, ["i"], { stdio: "ignore" });
  return !result.error && result.status === 0;
}

/** 返回一个可用的 7-Zip 解包命令；Windows 上找不到时下载官方 7zr.exe。 */
async function findExtractor() {
  const candidates = [];
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    candidates.push(path.join(programFiles, "7-Zip", "7z.exe"));
    candidates.push("7z", "7za", "7zr");
  } else {
    candidates.push("7zz", "7z", "7za", "7zr");
  }
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) || candidate.includes("/")) {
      if (fs.existsSync(candidate) && commandAvailable(candidate)) return candidate;
    } else if (commandAvailable(candidate)) {
      return candidate;
    }
  }
  if (process.platform === "win32") {
    const sevenZipr = await download(SEVENZIP.win7zr);
    if (commandAvailable(sevenZipr)) return sevenZipr;
  }
  fail(
    "could not find a 7-Zip command to unpack the Windows 7-Zip installer. " +
      "Install 7-Zip (7z/7zz) on this machine or run the Windows target on Windows.",
  );
}

function stageSevenZipUnix(assetArchive, target) {
  const work = makeTemp("gofile-7zip-");
  try {
    console.log("unpacking 7zz ...");
    const result = spawnSync("tar", ["-xJf", assetArchive, "-C", work], { stdio: "inherit" });
    if (result.error || result.status !== 0) {
      fail(`could not unpack ${path.basename(assetArchive)} with tar (xz support is required)`);
    }
    const extracted = findFile(work, "7zz");
    if (!extracted) fail("7zz was not found inside the 7-Zip archive");
    const destination = path.join(binariesDir, `${SEVENZIP_SIDECAR}-${target}`);
    fs.copyFileSync(extracted, destination);
    fs.chmodSync(destination, 0o755);
    return destination;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function stageSevenZipWindows(assetArchive) {
  const work = makeTemp("gofile-7zip-");
  try {
    const extractor = await findExtractor();
    console.log(`unpacking 7-Zip installer with ${extractor} ...`);
    run(extractor, ["x", "-y", `-o${work}`, assetArchive]);
    const executable = findFile(work, "7z.exe");
    const library = findFile(work, "7z.dll");
    if (!executable || !library) {
      fail("7z.exe and 7z.dll were not found inside the 7-Zip installer");
    }
    const destination = path.join(resourcesDir, "7zip");
    fs.mkdirSync(destination, { recursive: true });
    fs.copyFileSync(executable, path.join(destination, "7z.exe"));
    fs.copyFileSync(library, path.join(destination, "7z.dll"));
    return destination;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function chmodTree(dir, fileMode, dirMode) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      chmodTree(full, fileMode, dirMode);
      fs.chmodSync(full, dirMode);
    } else {
      fs.chmodSync(full, fileMode);
    }
  }
}

function stageLicenses(coreSource) {
  const destination = path.join(resourcesDir, "licenses");
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.join(destination, "third-party"), { recursive: true });

  const files = [
    // Gofile-Rust 自身许可证与桌面外壳第三方声明。
    [path.join(projectRoot, "LICENSE"), path.join(destination, "LICENSE")],
    [
      path.join(projectRoot, "THIRD_PARTY_NOTICES.md"),
      path.join(destination, "DESKTOP_THIRD_PARTY_NOTICES.md"),
    ],
    // Gofile-Core 与 Go 依赖的声明。
    [
      path.join(coreSource, "THIRD_PARTY_NOTICES.md"),
      path.join(destination, "THIRD_PARTY_NOTICES.md"),
    ],
  ];
  for (const [source, target] of files) {
    if (!fs.existsSync(source)) fail(`missing license file: ${source}`);
    fs.copyFileSync(source, target);
  }
  fs.cpSync(path.join(coreSource, "licenses"), path.join(destination, "third-party"), {
    recursive: true,
  });
  // 仓库中的部分许可证原文是只读的；tauri-build 在开发构建时会把资源复制到
  // target 目录，下一次构建再覆盖只读文件会失败。这里统一改成可写权限。
  chmodTree(destination, 0o644, 0o755);
}

function buildBackend(target, config, coreSource) {
  console.log(`building Go backend for ${config.goos}/${config.goarch} ...`);
  const output = path.join(
    binariesDir,
    `gofile-server-${target}${config.goos === "windows" ? ".exe" : ""}`,
  );
  const env = { ...process.env, GOOS: config.goos, GOARCH: config.goarch, CGO_ENABLED: "0" };
  run(
    "go",
    [
      "build",
      "-trimpath",
      "-buildvcs=false",
      "-ldflags",
      "-s -w",
      "-o",
      output,
      "./cmd/gofile",
    ],
    { cwd: coreSource, env },
  );
  return output;
}

function removeStaleSevenZip(target, config) {
  // 只保留当前目标需要的 7-Zip 文件，避免把其他平台的文件打进了资源包。
  for (const entry of fs.readdirSync(binariesDir)) {
    const isSidecar =
      entry.startsWith(`${SEVENZIP_SIDECAR}-`) || entry.startsWith("7zz-");
    if (isSidecar && entry !== `${SEVENZIP_SIDECAR}-${target}`) {
      fs.rmSync(path.join(binariesDir, entry), { force: true });
    }
  }
  if (config.family === "unix") {
    fs.rmSync(path.join(resourcesDir, "7zip"), { recursive: true, force: true });
  } else {
    for (const entry of fs.readdirSync(binariesDir)) {
      const isSidecar =
        entry.startsWith(`${SEVENZIP_SIDECAR}-`) || entry.startsWith("7zz-");
      if (isSidecar) fs.rmSync(path.join(binariesDir, entry), { force: true });
    }
  }
}

/**
 * 校验 Gofile-Core 源码目录。桌面外壳依赖核心 CLI 使用公开 app 包并保留
 * GOFILE_DESKTOP_PARENT_PID 父进程看护；提前报错比运行时神秘失败更清晰。
 */
function validateCoreSource(dir) {
  for (const relative of ["go.mod", "cmd/gofile", "LICENSE", "THIRD_PARTY_NOTICES.md", "licenses"]) {
    if (!fs.existsSync(path.join(dir, relative))) {
      fail(
        `Gofile-Core source "${dir}" is missing ${relative}. ` +
          "Clone MOCBear/Gofile-Core next to this repository (default ../Gofile-Core) or set GOFILE_CORE_SOURCE.",
      );
    }
  }
  const goMod = fs.readFileSync(path.join(dir, "go.mod"), "utf8");
  if (!goMod.includes("module github.com/MOCBear/Gofile-Core")) {
    fail(
      `Gofile-Core source "${dir}" does not declare module github.com/MOCBear/Gofile-Core. ` +
        "Update the checkout to the shared core repository.",
    );
  }
  const mainPath = path.join(dir, "cmd/gofile", "main.go");
  const mainSource = fs.existsSync(mainPath) ? fs.readFileSync(mainPath, "utf8") : "";
  if (!mainSource.includes('"github.com/MOCBear/Gofile-Core/app"')) {
    fail(
      `Gofile-Core source "${dir}" does not use the shared app package. ` +
        "Update the Gofile-Core checkout to a revision that supports the desktop backend.",
    );
  }
  let hasWatchdog = false;
  for (const entry of fs.readdirSync(path.join(dir, "cmd/gofile"))) {
    if (!entry.endsWith(".go")) continue;
    const source = fs.readFileSync(path.join(dir, "cmd/gofile", entry), "utf8");
    if (source.includes("GOFILE_DESKTOP_PARENT_PID")) {
      hasWatchdog = true;
      break;
    }
  }
  if (!hasWatchdog) {
    fail(
      `Gofile-Core source "${dir}" does not support the desktop parent-process watchdog ` +
        "(GOFILE_DESKTOP_PARENT_PID). Update the Gofile-Core checkout to a revision that includes it.",
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = args.target || hostTarget();
  const config = TARGETS[target];
  if (!config) {
    fail(
      `unsupported target "${target}". Supported targets: ${Object.keys(TARGETS).join(", ")}`,
    );
  }
  const coreSource = path.resolve(args.coreSource || defaultCoreSource);
  validateCoreSource(coreSource);

  fs.mkdirSync(binariesDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const backend = buildBackend(target, config, coreSource);
  const archive = await download(config.sevenzip);
  let sevenzip;
  if (config.family === "unix") {
    sevenzip = stageSevenZipUnix(archive, target);
  } else {
    sevenzip = await stageSevenZipWindows(archive);
  }
  removeStaleSevenZip(target, config);
  stageLicenses(coreSource);

  console.log(`\nstaged for ${target}:`);
  console.log(`  Gofile-Core: ${coreSource}`);
  console.log(`  Go backend:  ${path.relative(projectRoot, backend)}`);
  console.log(`  7-Zip:       ${path.relative(projectRoot, sevenzip)}`);
  console.log(`  licenses:    ${path.relative(projectRoot, path.join(resourcesDir, "licenses"))}`);
  console.log("\nNext: npm run tauri -- build" + (args.target ? ` --target ${target}` : ""));
}

main().catch((error) => fail(error && error.stack ? error.stack : String(error)));
