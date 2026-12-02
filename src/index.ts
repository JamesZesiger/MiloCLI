#!/usr/bin/env node
// Milo: a cat-themed front end. Claude Code runs in the background through the
// Agent SDK, and Milo runs full screen in the terminal.
if (!process.stdout.isTTY || !process.stdin.isTTY) {
  console.error('Milo runs full screen, so it needs a terminal for both input and output.')
  process.exit(1)
}

await (await import('./tui.js')).main()
