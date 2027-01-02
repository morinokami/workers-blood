# Rewriting pages with `HTMLRewriter`

`workers.rewrite_html` answers with a page, and changes some of its elements on the way to the client. This is Cloudflare's
[`HTMLRewriter`](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/), and it finds the elements by
[CSS selectors](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/#selectors):

```blood
/// Passes requests on to the server behind this Worker, and changes the pages that come back.
priv fn proxy(req: workers.Request) -> workers.Response needs { workers.Fetch, workers.Js } fails { workers.Error } {
    let response = workers.fetch(req)?
    if !(response.header("content-type") ?? "").starts_with("text/html") { return response }
    workers.rewrite_html(response, ["h1", "a[href]"]) { element =>
        match element.selector {
            "h1" => element.append(.Text(" (a copy)"))
            _ => mark(mut element)
        }
    }?
}

/// Tells search engines not to follow links to other sites.
priv fn mark(mut link: workers.Element) {
    if (link.attribute("href") ?? "").starts_with("https://") { link.set_attribute("rel", "nofollow") }
}
```

The function gets one element after another while the page arrives. The page waits for it, so it can look something up in KV, for example.

| Part of an element                                                        | What it does                                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `selector`                                                                | The one of the selectors that found the element                                |
| `tag_name`                                                                | The name of its tag, in lower case. Assign another one to rename the element   |
| `attribute(name)`, `set_attribute(name, value)`, `remove_attribute(name)` | Reads, sets or removes an attribute                                            |
| `before(…)`, `after(…)`                                                   | Puts something in front of the element, or behind it                           |
| `prepend(…)`, `append(…)`                                                 | Puts something in front of everything that is in the element, or behind it     |
| `set_inner_content(…)`, `replace(…)`                                      | Puts something in the place of what is in the element, or of the whole element |
| `remove()`                                                                | Removes the element with everything in it                                      |

`.Text(…)` shows up in the page as it is, whatever is in it. Only a `<script>` and a `<style>` are no place for it, because browsers read code there. `.Html(…)` becomes a
part of the page, with all elements and scripts in it. Don't use that for text that somebody else wrote.

## Testing

There is no `HTMLRewriter` in `blood test`, and `rewrite_html` fails there. Test what your function does to an element instead:

```blood
test "marks links to other sites" {
    let link = workers.Element.new("a[href]", "a", [("href", "https://example.com/")])
    mark(mut link)
    assert link.attribute("rel") == .Some("nofollow")
}
```

## Good to know

- The page always goes to the client. So `rewrite_html` only works in `on_fetch`, and fails in a handler for a queue, an alarm or a workflow. To look for something in a page
  without sending it, search the text that `response.body.text()?` returns.
- The answer begins before the first element, with the status and the headers of the page. Set headers on the page, not on what `rewrite_html` returns.
- When your function fails, the page ends there, and on Cloudflare [it looks whole](requests.md#streaming) to a client on the internet. Do what can fail before `rewrite_html`,
  when the client can still get an error.
- A page that is [compressed in R2](r2.md) works too, with gzip but not with Brotli.
- Any body is read as HTML. That is why `proxy` looks at the `content-type` first: a `<h1>` in a script would be changed too.
- An element that two selectors find comes twice, the second time with the changes of the first. What you put into the page doesn't come to your function, and what is in an
  element that you remove still does.
- Attributes are spelled as in the page. The `&` in a link is often an `&amp;`.
- Pages can leave out some end tags, such as `</li>`. Then Cloudflare treats the next end tag that it finds, such as `</ul>`, as the end of the element: `append` puts something
  in front of that tag, and `remove` removes everything up to that tag, and the tag too. Of several such elements in a row, only the first gets its `append` or `after`.
- Text, comments and the doctype can't be changed, only elements.
