/*! Adapted from Obscura (Apache-2.0), HTML_TO_MARKDOWN_JS and tool_links.
 * https://github.com/h4ckf0r0day/obscura/tree/508d54ebe01904df040f5952761a2c1b672dff4a
 * Agentrick changes: TypeScript DOM types, visible content only, restricted
 * links, bounded traversal, pagination and Markdown table headers.
 * See Obscura-LICENSE and Obscura-NOTICE in the application distribution.
 */

// This function runs in an isolated Chromium world without access to Node or the app.
// Keep it self-contained. Only the fixed extraction mode and paging options are passed in.
export function extractObscura(
  mode: "markdown" | "links",
  offset: number,
  internalOnly: boolean,
) {
  const maxNodes = 30000
  const maxText = 128000
  const pageSize = 8000
  const visible = (el: Element) => {
    if (el.matches("[hidden],[inert],[aria-hidden=true],[contenteditable]:not([contenteditable=false])")) return false
    const style = getComputedStyle(el)
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
  }
  const link = (a: Element) => {
    const raw = a.getAttribute("href")?.trim()
    if (!raw || raw.startsWith("#") || a.hasAttribute("download")) return
    const url = URL.parse(raw, document.baseURI)
    if (!url || url.username || url.password || url.href.length > 512) return
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    if (local ? !url.port || !["http:", "https:"].includes(url.protocol) : url.protocol !== "https:") return
    if (internalOnly && url.origin !== location.origin) return
    // Do not export signed URLs, search terms or session fragments from the page.
    url.search = ""
    url.hash = ""
    return url.href
  }
  const title = document.title.slice(0, 160)
  if (mode === "links") {
    const seen = new Set<string>()
    const links: { text: string; href: string }[] = []
    let inspected = 0
    let more = false
    for (const a of document.links) {
      if (++inspected > maxNodes) break
      if (!(a instanceof HTMLAnchorElement) || !a.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      if (a.closest("[hidden],[inert],[aria-hidden=true],form,[contenteditable]")) continue
      const href = link(a)
      if (!href || seen.has(href)) continue
      seen.add(href)
      if (seen.size <= offset) continue
      if (links.length >= 16) {
        more = true
        break
      }
      const text = (a.innerText || a.ariaLabel || a.title || "").trim().replace(/\s+/g, " ").slice(0, 160)
      links.push({ text, href })
    }
    return { title, links, nextOffset: more ? offset + links.length : null, truncated: inspected > maxNodes }
  }

  let visited = 0
  let remaining = maxText
  let truncated = false
  function toMd(el: Node, depth: number): string {
    if (++visited > maxNodes || remaining <= 0 || depth > 128) {
      truncated = true
      return ""
    }
    if (el.nodeType === Node.TEXT_NODE) {
      const text = el.textContent || ""
      if (text.length > remaining) truncated = true
      const part = text.slice(0, remaining)
      remaining -= part.length
      return part
    }
    if (!(el instanceof Element)) return ""
    const tag = el.tagName.toLowerCase()
    if (/^(script|style|noscript|link|meta|template|iframe|object|svg|canvas|input|textarea|select|form|dialog)$/.test(tag)) return ""
    if (!visible(el)) return ""
    const cells: string[] = []
    let children = ""
    for (const child of el.childNodes) {
      const part = toMd(child, depth + 1)
      if (tag === "tr" && child instanceof Element) cells.push(part.trim().replace(/\|/g, "\\|"))
      else if (tag === "button" && children && part.trim()) children += " " + part
      else children += part
      if (visited > maxNodes || remaining <= 0) break
    }
    if (tag !== "pre") children = children.replace(/\n{3,}/g, "\n\n")
    if (/^h[1-6]$/.test(tag)) return "\n" + "#".repeat(Number(tag[1])) + " " + children.trim() + "\n\n"
    switch (tag) {
      case "button": {
        const label = children.trim().replace(/\s+/g, " ") || el.getAttribute("aria-label")?.trim()
        const state = el.ariaPressed ?? el.ariaSelected
        const prefix = state === "true" ? "[x] " : state === "false" ? "[ ] " : ""
        return label ? "\n" + prefix + label + "\n" : ""
      }
      case "p": return "\n" + children.trim() + "\n\n"
      case "br": return "\n"
      case "hr": return "\n---\n\n"
      case "strong": case "b": return "**" + children + "**"
      case "em": case "i": return "*" + children + "*"
      case "code": return el.parentElement?.tagName === "PRE" ? children : "`" + children + "`"
      case "pre": return "\n```\n" + children + "\n```\n\n"
      case "blockquote": return "\n> " + children.trim().replace(/\n/g, "\n> ") + "\n\n"
      case "a": {
        const href = link(el)
        if (!href || !children.trim() || href.length > remaining) return children
        remaining -= href.length
        return "[" + children.trim() + "](" + href + ")"
      }
      case "img": return (el.getAttribute("alt") ?? "").slice(0, 160)
      case "li": return (el.parentElement?.tagName === "OL" ? "1. " : "- ") + children.trim() + "\n"
      case "table": case "ul": case "ol": return "\n" + children + "\n"
      case "tr": {
        const row = "| " + cells.join(" | ") + " |\n"
        return el.querySelector("th") && !el.previousElementSibling
          ? row + "| " + cells.map(() => "---").join(" | ") + " |\n" : row
      }
      case "div": case "section": case "article": case "main": case "aside": case "nav": case "header": case "footer":
        return "\n" + children
      default: return children
    }
  }
  const main = document.querySelector("main,[role=main]")
  const root = main?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ? main : document.body
  const md = toMd(root || document.documentElement, 0).replace(/\n{3,}/g, "\n\n").trim()
  const markdown = md.slice(offset, offset + pageSize)
  return {
    title, markdown, truncated: truncated || md.length > maxText,
    nextOffset: offset + pageSize < Math.min(md.length, maxText) ? offset + pageSize : null,
  }
}
