# Email

Cloudflare's [Email Service](https://developers.cloudflare.com/email-service/) sends mail for a Worker, and hands it the mail that arrives at your domain.

## Sending mail

A Worker that sends mail needs a binding in `cloudflare.config.ts`, and `workers.email` finds it by its name:

```ts
env: { MAIL: bindings.sendEmail() },
```

```blood
priv const MAIL: workers.Email.Binding = workers.email("MAIL")

priv fn send_invoice(to: str, pdf: Vec<u8>) needs { workers.Email } fails { workers.Error } {
    let _ = MAIL.send(
        from: .{ email: "shop@example.com", name: .Some("The shop") },
        to: [.new(to)],
        subject: "Your order",
        text: .Some("It is on its way. You find the invoice attached."),
        attachments: [.{ filename: "invoice.pdf", type: "application/pdf", content: pdf.clone() }],
    )?
}
```

`send` returns the ID of the mail. There are also `html`, `cc`, `bcc`, `reply_to` and `headers`. An attachment with a `content_id` is a picture in the HTML:
`.Some("logo")` is for `<img src="cid:logo">`.

Cloudflare only sends mail from a domain that you have [set up for it](https://developers.cloudflare.com/email-service/configuration/domains/). On the free
plan, it only goes to [addresses that you have verified](https://developers.cloudflare.com/email-service/configuration/destination-addresses/). `cf dev`
sends nothing: it shows the mail, and which files have its text.

When Cloudflare refuses a mail, the name of the error is [Cloudflare's
code](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes) for the reason:

```blood
/// Sends every reader a mail of their own, and returns those that Cloudflare refuses to write to.
priv fn publish(news: str, readers: [str]) -> Vec<str> needs { workers.Email } fails { workers.Error } {
    let lost: Vec<str> = []
    for reader in readers {
        let sent = try MAIL.send(from: .new("news@example.com"), to: [.new(reader)], subject: "News", html: .Some("$news"))
        match sent {
            .Ok(_) => {}
            // An earlier mail came back, or the reader called one spam.
            .Err(workers.Error { name: "E_RECIPIENT_SUPPRESSED", .. }) => lost.push(reader.clone())
            .Err(e) => fail e
        }
    }
    lost
}
```

Such a [suppression](https://developers.cloudflare.com/email-service/concepts/suppressions/) lasts for 24 hours, for seven days, or without an end, depending on the reason.
A domain has the setting [Drop suppressed recipients](https://developers.cloudflare.com/email-service/configuration/domains/#drop-suppressed-recipients), which is off at
first. When you turn it on, Cloudflare leaves these readers out instead of failing, and `lost` stays empty.

## Receiving mail

`cloudflare.config.ts` names the addresses whose mail the Worker gets. `*@example.com` stands for all mail to the domain that no other rule takes:

```ts
triggers: [triggers.email({ addresses: ["*@example.com"] })],
```

`npm run deploy` makes [routing rules](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/) of them. The domain has to
be [set up for mail](https://developers.cloudflare.com/email-service/configuration/domains/) before. `on_email` decides about each mail:

```blood
workers.on_email { message => try receive(message) }
```

```blood
priv fn receive(message: workers.Email.Incoming) needs { workers.Live } fails { workers.Error } {
    match message.to {
        "office@example.com" => message.forward("ada@example.com")?
        "help@example.com" => open_ticket(message)?
        _ => message.reject("there is nobody here")
    }
}

/// Hands the whole mail to another server. When this fails, the mail comes again later.
priv fn open_ticket(message: workers.Email.Incoming) needs { workers.Live } fails { workers.Error } {
    let response = workers.fetch(.post("https://tickets.example.com/", message.raw.clone()))?
    if !response.is_ok() { fail workers.Error { message: "the ticket server answered ${response.status}" } }
    // Some mail can't be answered, such as an automatic answer. It has arrived all the same.
    let reply = try message.reply(from: .new(message.to), subject: "We have your mail", text: .Some("You hear from us soon."))
    if reply is .Err(e) { std.Log.info("no reply", [.Str("why", e.message)]) }
}
```

`message.headers` has the subject and the rest. `message.raw` is the whole mail in the MIME format, as a body that can be read once. This package doesn't take
it apart.

**Cloudflare doesn't keep the mail.** One that the handler neither forwards nor stores is gone, and nobody tells the sender. When the handler fails, the server
that sent the mail tries again later. So the same mail can come more than once. After `message.reject` it doesn't come again.

`cf dev` takes a mail over HTTP, and answers whether the handler accepted it:

```bash
curl 'http://localhost:8787/cdn-cgi/local/email?from=ada@example.com&to=help@example.com' \
    -d $'From: ada@example.com\nTo: help@example.com\nSubject: Hi\nMessage-ID: <1@example.com>\n\nHello'
```

## Mail in a test

A test makes up a mail, and looks at what became of it. `Tickets` is a layer that answers in place of the ticket server:

```blood
test "opens a ticket for the help desk" {
    provide { workers.Memory } {
        provide { Tickets } {
            receive(.{ from: "ada@example.com", to: "help@example.com", raw: .Text("Subject: Help\r\n\r\nIt is broken.") })?
            assert workers.Email.Memory.replied()[0].subject == "We have your mail"
            receive(.{ from: "ada@example.com", to: "ceo@example.com" })?
            assert workers.Email.Memory.rejected() == ["there is nobody here"]
        }
    }
}
```

`workers.Email.Memory.sent(MAIL)` has the mails that went out through a binding, and `forwarded()` those that were sent on.

## Good to know about mail

- A mail can go to 50 addresses, counting `to`, `cc` and `bcc`, and can have 32 attachments and 25 MiB. Don't put people who don't know each other into the same
  `to`.
- Of the headers that you add, Cloudflare takes those that start with `x-`, and [some
  others](https://developers.cloudflare.com/email-service/reference/headers/) such as `list-unsubscribe`. It refuses a mail that has any other.
- A mail can only be forwarded to addresses that you have verified, and answered once, from an address of the domain that it came to.
- `message.from` is what the sender's server claims. Don't let anybody do something only because of it.
- `cf dev` knows few of these rules. Try them with real mail before you rely on them: with `bindings.sendEmail({ dev: { remote: true } })`, it sends for real.
