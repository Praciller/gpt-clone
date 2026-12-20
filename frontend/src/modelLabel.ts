export function shortModelLabel(model: string) {
  if (model === 'gemini-3.5-flash-lite') return 'Gemini 3.5 Flash-Lite'
  const name = model.replace(/:free$/, '').split('/').at(-1) ?? model
  return name.replace(/-\d{4}-\d{2}-\d{2}$/, '') || model
}
