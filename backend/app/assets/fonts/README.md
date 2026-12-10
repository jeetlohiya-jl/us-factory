# Packing List fonts

Embedded in the Packing List PDF (`app/domain/packing_list_pdf.py`).
All three families are licensed under the SIL Open Font License 1.1 (https://openfontlicense.org), which allows
bundling and embedding them in documents.

| Family | Files | Source |
| --- | --- | --- |
| Inter | Inter-Regular / Medium / SemiBold / Bold | https://rsms.me/inter (Latin subset, via @fontsource/inter) |
| Fraunces | Fraunces-Bold | https://github.com/undercasetype/Fraunces (Latin subset, via @fontsource/fraunces) |
| JetBrains Mono | JetBrainsMono-Regular / Medium | https://www.jetbrains.com/lp/mono/ (Latin subset, via @fontsource/jetbrains-mono) |

The files are the Latin subsets converted from WOFF2 to TrueType (reportlab can only embed TrueType). If a font file is
missing the renderer falls back to the built-in Helvetica / Times / Courier so a PDF is still produced.
