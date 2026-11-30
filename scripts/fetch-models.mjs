// Downloads the open-source Piper voices used by lib/tts.ts into ./models.
// Runs as `postinstall`, so both local installs and Vercel builds get them;
// vercel.json then bundles ./models into the function.
//
// Set LINGO_SKIP_MODELS=1 to skip (the bot then replies with text only).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const RELEASE_BASE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models'

// name -> { sha256 of the .tar.bz2, a file that proves the extract finished }
const MODELS = [
  {
    name: 'vits-piper-pt_BR-faber-medium',
    sha256: '7add3f923ad6bc25ca8a192805fd1a64d1b3893e4611c4a9719545a825039a83',
    marker: 'pt_BR-faber-medium.onnx'
  },
  {
    name: 'vits-piper-zh_CN-chaowen-medium',
    sha256: '1b69bdcf10bb6331c7f8a7591940febeb175c6bb86caa3802d96531f8e4ad211',
    marker: 'zh_CN-chaowen-medium.onnx'
  }
]

const modelsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'models')

async function fetchModelAsync({ name, sha256, marker }) {
  const targetDir = path.join(modelsDir, name)
  if (existsSync(path.join(targetDir, marker))) {
    console.log(`[models] ${name}: already present`)
    return
  }

  console.log(`[models] ${name}: downloading`)
  const response = await fetch(`${RELEASE_BASE}/${name}.tar.bz2`)
  if (!response.ok) throw new Error(`${name}: download failed with HTTP ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())

  const actual = createHash('sha256').update(archive).digest('hex')
  if (actual !== sha256) throw new Error(`${name}: checksum mismatch (expected ${sha256}, got ${actual})`)

  mkdirSync(modelsDir, { recursive: true })
  rmSync(targetDir, { recursive: true, force: true })
  const archivePath = path.join(modelsDir, `${name}.tar.bz2`)
  writeFileSync(archivePath, archive)
  try {
    execFileSync('tar', ['-xjf', archivePath, '-C', modelsDir], { stdio: 'inherit' })
  } finally {
    rmSync(archivePath, { force: true })
  }
  if (!existsSync(path.join(targetDir, marker))) throw new Error(`${name}: archive did not contain ${marker}`)
  console.log(`[models] ${name}: ready (${Math.round(readFileSync(path.join(targetDir, marker)).length / 1048576)} MB)`)
}

if (process.env.LINGO_SKIP_MODELS === '1') {
  console.log('[models] LINGO_SKIP_MODELS=1 — skipping voice model download')
} else {
  for (const model of MODELS) await fetchModelAsync(model)
}
