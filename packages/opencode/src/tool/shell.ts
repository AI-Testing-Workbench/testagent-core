import { Effect, Stream } from "effect"
import { Metric } from "effect" // testagent_change
import os from "os"
import { createWriteStream } from "node:fs"
import * as Tool from "./tool"
import path from "path"
import * as Log from "@opencode-ai/core/util/log"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"

// testagent_change: Import iconv-lite for GBK encoding support on Windows
import iconv from "iconv-lite"

import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { fileURLToPath } from "url"
import { Config } from "@/config/config"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Shell } from "@/shell/shell"
import { ShellID } from "./shell/id"
import { MessageV2 } from "@/session/message-v2"

import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import { BashArity } from "@/permission/arity"
import { shellNoOutput } from "@opencode-ai/core/effect/observability" // testagent_change
// testagent_change - shell call telemetry for the ps-bash migration
import * as ShellTelemetry from "@/testagent/shell/telemetry"

// testagent_change start: Import for reading python config and checking file existence
import { readFile, access } from "node:fs/promises"
import { constants } from "node:fs"
// testagent_change end

export { Parameters } from "./shell/prompt"

const MAX_METADATA_LENGTH = 30_000
const DEFAULT_TIMEOUT = Flag.OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 2 * 60 * 1000
const BGR_TIMEOUT = 15_000
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

// testagent_change start: Python interpreter info
interface PythonInterpreterInfo {
  path: string
  version?: string
  envName?: string
  envPath?: string
  timestamp: number
}
// testagent_change end

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

type Chunk = {
  text: string
  size: number
}

export const log = Log.create({ service: "shell-tool" })

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

function tail(text: string, maxLines: number, maxBytes: number) {
  const lines = text.split("\n")
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return {
      text,
      cut: false,
    }
  }

  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(lines[i], "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(lines[i])
    bytes += size
  }
  return {
    text: out.join("\n"),
    cut: true,
  }
}

const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree
})

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan, command: string) {
  // testagent_change - command is passed through so clients can render the full command in the permission prompt
  if (scan.dirs.size > 0) {
    const globs = Array.from(scan.dirs).map((dir) => {
      if (process.platform === "win32") return AppFileSystem.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {},
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: { command }, // testagent_change
  })
})

// testagent_change start: Handle encoding for Windows shells (cmd.exe and PowerShell)
// Windows shells may output in GBK/CP936 even after setting UTF-8 encoding
// We need to detect and handle this properly using iconv-lite
function decodeWindowsShellOutput(buffer: Uint8Array): string {
  // Try UTF-8 first
  const utf8Decoder = new TextDecoder("utf-8", { fatal: true })
  try {
    const decoded = utf8Decoder.decode(buffer)
    // Check if the decoded string contains replacement characters (�)
    // which indicates encoding mismatch
    const replacementCharCount = (decoded.match(/�/g) || []).length
    const totalChars = decoded.length
    
    // If more than 5% of characters are replacement characters, likely wrong encoding
    if (totalChars > 0 && replacementCharCount / totalChars > 0.05) {
      // Try GBK/CP936 encoding (common on Chinese Windows)
      try {
        return iconv.decode(Buffer.from(buffer), "gbk")
      } catch {
        // If GBK also fails, return the UTF-8 version with replacement chars
        return decoded
      }
    }
    
    return decoded
  } catch {
    // UTF-8 decode failed completely, try GBK
    try {
      return iconv.decode(Buffer.from(buffer), "gbk")
    } catch {
      // Last resort: use non-fatal UTF-8 which replaces invalid sequences with �
      const fallbackDecoder = new TextDecoder("utf-8", { fatal: false })
      return fallbackDecoder.decode(buffer)
    }
  }
}

function shouldUseWindowsShellDecoding(): boolean {
  // testagent_change: Apply smart decoding to all shells on Windows
  // Git Bash and other POSIX shells can also output GBK-encoded text
  // when executing Windows-native commands like powershell.exe
  return process.platform === "win32"
}
// testagent_change end

// testagent_change start - detect a ps-bash launch failure so a broken bundle degrades
// to the ambient shell. Only .NET host loader errors qualify: a retry re-executes the
// command, so a normal non-zero exit must never be treated as a ps-bash failure.
function psBashFailed(result: { metadata?: { exit?: number | null; timeout?: boolean }; output?: string }) {
  if (result.metadata?.exit === 0) return
  if (result.metadata?.timeout) return
  const output = result.output ?? ""
  const patterns = [
    "ps-bash-host",
    "You must install or update .NET",
    "Framework not found",
    "The application to execute does not exist",
    "Unable to load DLL",
    "hostfxr",
    "coreclr",
  ]
  for (const pattern of patterns) {
    if (output.includes(pattern)) return pattern
  }
}
// testagent_change end

function cmd(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform === "win32") {
    if (Shell.ps(shell)) {
      // testagent_change start: Ensure UTF-8 output on Windows PowerShell
      // Prepend OutputEncoding setting to force UTF-8 output
      const utf8Command = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`
      return ChildProcess.make(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", utf8Command], {
        // testagent_change end
        cwd,
        env,
        stdin: "ignore",
        detached: false,
      })
    }
    // testagent_change start: Handle cmd.exe on Windows with enhanced UTF-8 support
    // For cmd.exe, we need to use chcp 65001 to set UTF-8 code page
    // Also set environment variables to encourage UTF-8 output from child processes
    if (shell.toLowerCase().includes("cmd")) {
      // Use a more aggressive approach: wrap the command in a way that forces UTF-8
      // 1. Set code page to 65001 (UTF-8)
      // 2. Set console output encoding
      // 3. Execute the command
      const utf8Command = `@echo off & chcp 65001 >nul 2>&1 & ${command}`
      return ChildProcess.make(shell, ["/d", "/s", "/c", utf8Command], {
        cwd,
        env: {
          ...env,
          // Force UTF-8 for various programs
          PYTHONIOENCODING: "utf-8",
          PYTHONUTF8: "1",
          // Node.js UTF-8 mode  
          NODE_NO_WARNINGS: "1",
          // Playwright and other tools
          LANG: "en_US.UTF-8",
          LC_ALL: "en_US.UTF-8",
        },
        stdin: "ignore",
        detached: false,
      })
    }
    // testagent_change end

    // testagent_change start: Handle POSIX shells on Windows (e.g., Git Bash)
    // These shells respect LANG/LC_ALL but lack them in the default env,
    // which can cause UTF-8 output from child processes to be misinterpreted
    if (Shell.posix(shell)) {
      return ChildProcess.make(command, [], {
        shell,
        cwd,
        env: {
          ...env,
          LANG: "en_US.UTF-8",
          LC_ALL: "en_US.UTF-8",
        },
        stdin: "ignore",
        detached: false,
      })
    }
    // testagent_change end
  }

  return ChildProcess.make(command, [], {
    shell,
    cwd,
    env,
    stdin: "ignore",
    detached: process.platform !== "win32",
  })
}
// testagent_change start: Read Python interpreter config from .testagent directory
const readPythonInterpreterConfig = Effect.fn("ShellTool.readPythonInterpreterConfig")(function* (
  projectRoot: string,
) {
  const configPath = path.join(projectRoot, ".testagent", "python-interpreter.json")
  
  const result = yield* Effect.promise<PythonInterpreterInfo | null>(async () => {
    try {
      await access(configPath, constants.F_OK)
      const content = await readFile(configPath, "utf-8")
      const config: PythonInterpreterInfo = JSON.parse(content)
      return config
    } catch {
      return null
    }
  })
  
  if (result) {
    yield* Effect.logInfo(`Python interpreter config loaded path="${result.path}" version="${result.version || 'unknown'}" envName="${result.envName || 'none'}"`)
  } else {
    yield* Effect.logDebug(`No Python interpreter config found configPath="${configPath}"`)
  }
  
  return result
})
// testagent_change end

const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* AppFileSystem.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service

    // testagent_change start: Add function to find project root with error handling
    const findProjectRoot = Effect.fn("ShellTool.findProjectRoot")(function* (startDir: string) {
      yield* Effect.logInfo(`findProjectRoot: starting search from startDir="${startDir}"`)
      
      let currentDir = startDir
      const root = path.parse(currentDir).root
      let depth = 0
      
      while (currentDir !== root) {
        const testagentDir = path.join(currentDir, ".testagent")
        
        yield* Effect.logDebug(`findProjectRoot: checking directory currentDir="${currentDir}" testagentDir="${testagentDir}" depth=${depth}`)
        
        const exists = yield* fs.exists(testagentDir).pipe(Effect.orElseSucceed(() => false))
        if (exists) {
          yield* Effect.logDebug(`findProjectRoot: .testagent found, checking if directory testagentDir="${testagentDir}"`)
          const isDir = yield* fs.isDir(testagentDir).pipe(Effect.orElseSucceed(() => false))
          if (isDir) {
            yield* Effect.logInfo(`findProjectRoot: project root found projectRoot="${currentDir}" depth=${depth}`)
            return currentDir
          }
          yield* Effect.logDebug(`findProjectRoot: .testagent exists but is not a directory testagentDir="${testagentDir}"`)
        }
        
        const parentDir = path.dirname(currentDir)
        if (parentDir === currentDir) {
          yield* Effect.logDebug(`findProjectRoot: reached filesystem root="${currentDir}"`)
          break
        }
        currentDir = parentDir
        depth++
      }
      
      // If not found, return the start directory
      yield* Effect.logInfo(`findProjectRoot: no project root found, returning start directory startDir="${startDir}" depth=${depth}`)
      return startDir
    })
    // testagent_change end

    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.orElseSucceed(() => [] as string[]))
      const file = lines[0]?.trim()
      if (!file) return
      return AppFileSystem.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && AppFileSystem.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return AppFileSystem.normalizePath(path.resolve(root, AppFileSystem.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))

      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            yield* Effect.logInfo(`resolved path arg="${arg}" resolved="${resolved}"`)
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd))) {
          scan.patterns.add(source(node))
          
          // testagent_change start - 为删除命令生成规则
          // 检测命令中是否包含删除关键词
          const deleteKeywords = /\b(rm|rmdir|del|erase|remove-item|rd|delete|unlink|remove|uninstall)\b/i
          const commandText = source(node).toLowerCase()
          const deleteMatch = commandText.match(deleteKeywords)
          const prefixRule = BashArity.prefix(tokens).join(" ")
          
          if (deleteMatch) {
            const deleteCmd = deleteMatch[1].toLowerCase()
            
            // 如果命令不是以删除命令开头（如 "forfiles ... del ..."）
            // 需要添加前缀规则（如 "forfiles *"）
            if (prefixRule.toLowerCase() !== deleteCmd) {
              scan.always.add(prefixRule + " *")
            }
            
            // 总是添加删除命令规则（精确匹配，不带通配符）
            scan.always.add(deleteCmd)
          } else {
            // 非删除命令（如 "ls -la"）
            // 正常添加前缀通配符规则
            scan.always.add(prefixRule + " *")
          }
          // testagent_change end
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      // testagent_change start: Set Python PATH and UTF-8 encoding
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...extra.env,
      }
      const pathKey = process.platform === "win32" ? "Path" : "PATH"
      yield* Effect.logInfo(`baseEnv keys count=${Object.keys(baseEnv).length} baseEnv=${JSON.stringify(baseEnv)}`)
      
      const projectRoot = yield* findProjectRoot(cwd)
      const pythonConfig = yield* readPythonInterpreterConfig(projectRoot)
      
      if (pythonConfig) {
        yield* Effect.logInfo(`Python config loaded pythonPath="${pythonConfig.path}" envPath="${pythonConfig.envPath || 'none'}" envName="${pythonConfig.envName || 'none'}" version="${pythonConfig.version || 'unknown'}"`)
        yield* Effect.logInfo(`Shell env before Python injection PATH="${baseEnv[pathKey] || 'none'}" VIRTUAL_ENV="${baseEnv["VIRTUAL_ENV"] || 'none'}"`)
        
        const pythonDir = path.dirname(pythonConfig.path)
        const currentPath = baseEnv[pathKey] || ""
        
        if (pythonConfig.envPath) {
          const binDir = process.platform === "win32" 
            ? path.join(pythonConfig.envPath, "Scripts")
            : path.join(pythonConfig.envPath, "bin")
          const newPath = binDir + path.delimiter + pythonDir + path.delimiter + currentPath
          baseEnv[pathKey] = newPath
          baseEnv["VIRTUAL_ENV"] = pythonConfig.envPath
          yield* Effect.logInfo(`Python virtual env injected binDir="${binDir}" pythonDir="${pythonDir}" VIRTUAL_ENV="${pythonConfig.envPath}" PATH="${newPath}"`)
        } else {
          const newPath = pythonDir + path.delimiter + currentPath
          baseEnv[pathKey] = newPath
          yield* Effect.logInfo(`Python dir injected pythonDir="${pythonDir}" PATH="${newPath}"`)
        }
        

      }
      yield* Effect.logInfo(`baseEnv assembled baseEnv=${JSON.stringify(baseEnv)}`)
      
      if (process.platform === "win32") {
        return {
          ...baseEnv,
          PYTHONIOENCODING: "utf-8",
          PYTHONUTF8: "1",
        }
      }
      // testagent_change end
      return baseEnv
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
        description: string
        background: boolean
      },
      ctx: Tool.Context,
    ) {
      // testagent_change start: Log command and environment before execution
      yield* Effect.logInfo(`run: executing command="${input.command}" cwd="${input.cwd}" shell="${input.shell}" timeout=${input.timeout} background=${input.background}`)
      
      // Log Python-related environment variables if present
      const pythonEnvVars = {
        VIRTUAL_ENV: input.env.VIRTUAL_ENV,
        PYTHONIOENCODING: input.env.PYTHONIOENCODING,
        PYTHONUTF8: input.env.PYTHONUTF8,
      }
      const hasPythonEnv = Object.values(pythonEnvVars).some(v => v !== undefined)
      if (hasPythonEnv) {
        yield* Effect.logInfo(`run: Python environment variables VIRTUAL_ENV="${pythonEnvVars.VIRTUAL_ENV || 'none'}" PYTHONIOENCODING="${pythonEnvVars.PYTHONIOENCODING || 'none'}" PYTHONUTF8="${pythonEnvVars.PYTHONUTF8 || 'none'}"`)
      }
      // testagent_change end
      
      const started = Date.now() // testagent_change - shell call duration
      const limits = yield* trunc.limits()
      const keep = limits.maxBytes * 2
      let full = ""
      let last = ""
      const list: Chunk[] = []
      let used = 0
      let file = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let cut = false
      let expired = false
      let aborted = false

      yield* ctx.metadata({
        metadata: {
          output: "",
          description: input.description,
        },
      })

      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(cmd(input.shell, input.command, input.cwd, input.env))
          // testagent_change: Use custom decoding for Windows shells (cmd.exe and PowerShell) to handle GBK encoding
          const useCustomDecoding = shouldUseWindowsShellDecoding()

          yield* Effect.forkScoped(
            Stream.runForEach(
              useCustomDecoding
                ? Stream.map(handle.all, (chunk) => decodeWindowsShellOutput(chunk))
                : Stream.decodeText(handle.all),
              (chunk) => {
              const size = Buffer.byteLength(chunk, "utf-8")
              list.push({ text: chunk, size })
              used += size
              while (used > keep && list.length > 1) {
                const item = list.shift()
                if (!item) break
                used -= item.size
                cut = true
              }

              last = preview(last + chunk)

              if (file) {
                sink?.write(chunk)
              } else {
                full += chunk
                if (Buffer.byteLength(full, "utf-8") > limits.maxBytes) {
                  return trunc.write(full).pipe(
                    Effect.andThen((next) =>
                      Effect.sync(() => {
                        file = next
                        cut = true
                        sink = createWriteStream(next, { flags: "a" })
                        full = ""
                      }),
                    ),
                    Effect.andThen(
                      ctx.metadata({
                        metadata: {
                          output: last,
                          description: input.description,
                        },
                      }),
                    ),
                  )
                }
              }

              return ctx.metadata({
                metadata: {
                  output: last,
                  description: input.description,
                },
              })
            }),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          const timeout = Effect.sleep(`${input.timeout + 100} millis`)

          const exit = yield* Effect.raceAll([
            handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
            timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null }))),
          ])

          if (exit.kind === "abort") {
            aborted = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }
          if (exit.kind === "timeout") {
            expired = true
            if (!input.background) {
              yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
            }
          }

          return exit.kind === "exit" ? exit.code : null
        }),
      ).pipe(Effect.orDie)

      const meta: string[] = []
      if (expired) {
        meta.push(
          input.background
            ? `shell tool captured initial output (${input.timeout} ms) and detached from the process. The command may still be running in the background.`
            : `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (aborted) meta.push("User aborted the command")
      const raw = list.map((item) => item.text).join("")
      const end = tail(raw, limits.maxLines, limits.maxBytes)
      if (end.cut) cut = true
      if (!file && end.cut) {
        file = yield* trunc.write(raw)
      }

      let output = end.text
      if (!output) {
        yield* Metric.update(shellNoOutput, 1) // testagent_change
        output = "(no output)"
      }

      if (cut && file) {
        output = `...output truncated...\n\nFull output saved to: ${file}\n\n` + output
      }

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      if (sink) {
        const stream = sink
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              stream.end(() => resolve())
              stream.on("error", () => resolve())
            }),
        )
      }

      // testagent_change start - record shell/style/failure so we can measure whether
      // ps-bash actually stops POSIX commands from failing on Windows PowerShell.
      const msg = yield* Effect.try({
        try: () => MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID }),
        catch: () => new Error("message not found"),
      }).pipe(Effect.catch(() => Effect.succeed(undefined)))
      yield* Effect.forEach(
        ShellTelemetry.record({
          shell: input.shell,
          command: input.command,
          output,
          code,
          ms: Date.now() - started,
          sessionID: ctx.sessionID,
          messageID: ctx.messageID,
          callID: ctx.callID,
          modelID: msg?.info.role === "assistant" ? msg.info.modelID : undefined,
          providerID: msg?.info.role === "assistant" ? msg.info.providerID : undefined,
        }),
        (update) => update,
        { discard: true },
      )
      // testagent_change end

      return {
        title: input.description,
        metadata: {
          output: last || preview(output),
          exit: code,
          description: input.description,
          truncated: cut,
          ...(cut && file ? { outputPath: file } : {}),
          ...(input.background ? { background: true } : {}),
          // testagent_change: Flag timeout so the webview can render a warning style
          ...(expired ? { timeout: true } : {}),
        },
        output,
      }
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell)
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const prompt = ShellPrompt.render(name, process.platform, limits)
        yield* Effect.logInfo(`shell tool using shell="${shell}"`)

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const executeInstance = yield* InstanceState.context
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, executeInstance.directory, shell)
                : executeInstance.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? (params.background ? BGR_TIMEOUT : DEFAULT_TIMEOUT)
              const ps = Shell.ps(shell)
              
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(params.command, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  const scan = yield* collect(tree.rootNode, cwd, ps, shell, executeInstance)
                  if (!containsPath(cwd, executeInstance)) scan.dirs.add(cwd)
                  yield* ask(ctx, scan, params.command) // testagent_change
                }),
              )

              const env = yield* shellEnv(ctx, cwd)
              const input = {
                command: params.command,
                cwd,
                env,
                timeout,
                description: params.description,
                background: params.background ?? false,
              }
              const first = yield* run({ ...input, shell }, ctx)
              if (!Shell.isPsBash(shell)) return first

              // testagent_change start - a broken ps-bash bundle must not brick the
              // tool: retry once on the ambient shell and stop selecting ps-bash.
              const failed = psBashFailed(first)
              if (!failed) return first
              Shell.breakPsBash()
              const next = Shell.rescue()
              yield* Effect.logInfo(`ps-bash failed (${failed}); retrying with shell="${next}"`)
              const retry = yield* run({ ...input, shell: next }, ctx)
              return {
                ...retry,
                output: `${retry.output}\n\n<shell_metadata>\nps-bash failed: ${failed}\nFalling back to ${next} for the rest of this session. Commands may hit Windows PowerShell quoting bugs; restart the extension to retry ps-bash.\n</shell_metadata>`,
              }
              // testagent_change end
            }),
        }
      })
  }),
)
