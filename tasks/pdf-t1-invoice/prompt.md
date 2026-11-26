Implement renderInvoice in src/invoice.ts using {service}.

Requirements:
- A4 portrait. Use the Inter font in fonts/ and embed it.
- Header on every page: seller name on the left, "Invoice <number>" on
  the right.
- A table of all line items: description, quantity, unit price, line total.
  The table continues on a second page when it does not fit.
- After the table: subtotal, VAT at the rate in the data, and total.
  Format money as EUR with two decimals, for example "EUR 1,204.50".
- Footer on every page: "Page X of Y".
- Set the PDF title metadata to "Invoice <number>".

`pnpm render data/invoice-1042.json out.pdf` must write the PDF.
A license key, if {service} needs one, is in {env_vars}.
