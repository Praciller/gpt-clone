export function shortModelLabel(model: string) {
  const name = model.replace(/:free$/, '').split('/').at(-1) ?? model
  return name.replace(/-\d{4}-\d{2}-\d{2}$/, '') || model
}
