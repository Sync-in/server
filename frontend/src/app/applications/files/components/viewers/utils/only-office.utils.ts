declare global {
  interface Window {
    DocsAPI?: any
  }
}

let scriptLoad: Promise<void> | undefined

export default function loadScript(url: string): Promise<void> {
  // The live editor and any revision previews share a single SDK in the page.
  if (window.DocsAPI) return Promise.resolve()
  if (scriptLoad) return scriptLoad

  const script = document.createElement('script')
  scriptLoad = new Promise<void>((resolve, reject) => {
    script.src = url
    script.async = true
    script.onload = () => resolve()
    script.onerror = reject
    document.body.appendChild(script)
  }).finally(() => {
    scriptLoad = undefined
    if (!window.DocsAPI) script.remove()
  })
  return scriptLoad
}
