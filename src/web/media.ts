import { createContext } from "react"

/** The path that serves the worktree's images and videos, next to the gate page's API. */
export const mediaRoute = (trpcUrl: string): string => trpcUrl.replace(/\/trpc$/, "/file/")

/** What a relative media `src` resolves against: the media route, and the shown file. */
export interface MediaBase {
  readonly route: string
  readonly filePath: string
}

export const MediaBaseContext = createContext<MediaBase | undefined>(undefined)

const ORIGIN = "http://gate.invalid"

/**
 * `src` on the media route; a remote or absolute `src` stays as it is. One that
 * leaves the worktree is `undefined`.
 */
export const mediaSrc = (src: string, base: MediaBase | undefined): string | undefined => {
  if (base === undefined || src.startsWith("/")) return src
  const file = base.filePath.split("/").map(encodeURIComponent).join("/")
  let url: URL
  try {
    url = new URL(src, ORIGIN + base.route + file)
  } catch {
    return src
  }
  if (url.origin !== ORIGIN) return src
  return url.pathname.startsWith(base.route) ? url.pathname + url.search + url.hash : undefined
}

export const isVideo = (src: string): boolean => /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(src)
