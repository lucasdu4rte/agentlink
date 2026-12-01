async function main(): Promise<void> {
  const target = { service: 'agentlink', name: `check-secrets-${process.pid}` }

  await Bun.secrets.set({ ...target, value: 'probe' })
  const stored = await Bun.secrets.get(target)
  const deleted = await Bun.secrets.delete(target)
  const afterDelete = await Bun.secrets.get(target)

  if (stored !== 'probe' || !deleted || afterDelete !== null) {
    console.error('fail', { stored, deleted, afterDelete })
    process.exit(1)
  }
  console.log('ok')
}

main()
