/** Calls `line` for each newline-ended line of `stream`, and `ended` once it ends. */
export const eachLine = (
  stream: NodeJS.ReadableStream,
  line: (text: string) => void,
  ended: () => void = () => {},
): void => {
  let rest = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n")
    rest = lines.pop()!
    for (const text of lines) line(text)
  })
  stream.on("end", ended)
}
