# Every steering file has one widget format

Steering files once came in several formats (`qa`, `review`, `findings`, and
formats a workflow declared in code), each paired with a mode whose shell
commands a repository could replace. The editor and the phone UI each chose a
format their own way, and declared formats fell back to plain markdown in both.
We replaced them all with one format: a markdown document of typed widgets,
started by emoji headings, which gtd itself validates and serializes. A
repository can narrow the widgets a step allows, but it can no longer plug in
its own format or validator — that freedom is what kept every surface from
understanding every file.

## Amendment: a steering schema narrows the structure

A step can declare a steering schema for its file: fixed sections matched by
heading text, repeated parts, and the widget kinds each part takes. The schema
narrows where widgets appear; it does not change the format, and gtd still
validates it. gtd checks every agent and human turn against the schema, shows it
in the prompt and on the gate page, and reads the file back through it.
