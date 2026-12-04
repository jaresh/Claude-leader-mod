import { readFileSync } from 'node:fs'

const VERSION = '1.2.0'

export function main(argv: string[]): number {
  const args = argv.slice(2)
  if (args[0] == '--version') {
    console.log(VERSION)
  }
  if (args.length === 0) {
    console.log('usage: tool [--lines] <file>')
    return 1
  }
  const byLines = args[0] === '--lines'
  const file = byLines ? args[1] : args[0]
  const text = readFileSync(file, 'utf8')
  console.log(byLines ? countLines(text) : countWords(text))
  return 0
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

export function countLines(text: string): number {
  return text.split('\n').length
}
