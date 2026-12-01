import { createInterface } from 'node:readline/promises'
import { CliError } from './errors'
import type { PromptOptions } from './deps'

const ETX = '\u0003'
const DELETE = '\u007f'
const INTERRUPTED_EXIT_CODE = 130

async function readLine(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await lines.question(question)
  } finally {
    lines.close()
  }
}

async function readPipedLine(question: string): Promise<string> {
  process.stdout.write(question)
  const lines = createInterface({ input: process.stdin })
  try {
    for await (const line of lines) return line
    return ''
  } finally {
    lines.close()
  }
}

function readHiddenLine(question: string): Promise<string> {
  const { stdin, stdout } = process
  return new Promise((resolve, reject) => {
    let typed = ''
    const finish = (settle: () => void) => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      stdout.write('\n')
      settle()
    }
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') return finish(() => resolve(typed))
        if (character === ETX) return finish(() => reject(new CliError('Cancelado.', INTERRUPTED_EXIT_CODE)))
        typed = character === DELETE || character === '\b' ? typed.slice(0, -1) : typed + character
      }
    }
    stdout.write(question)
    stdin.setEncoding('utf8')
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
  })
}

export async function promptUser(question: string, options: PromptOptions = {}): Promise<string> {
  if (!options.secret) return readLine(question)
  return process.stdin.isTTY ? readHiddenLine(question) : readPipedLine(question)
}
