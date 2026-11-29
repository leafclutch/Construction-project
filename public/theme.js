// Apply the saved or system theme before first paint. A file, not inline: the server's CSP
// only runs scripts from our own address. Kept in step with src/app/theme.ts.
try {
  var t = localStorage.getItem('ns.theme')
  if (!t) t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  document.documentElement.dataset.theme = t
  // Status bar colour = the app bar (surface) colour.
  document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#19202c' : '#ffffff'
} catch {}
