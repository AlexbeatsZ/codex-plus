# Third-party notices

## Dubias model fingerprint detector

The model test includes the offline core from [Dubias](https://github.com/Ikaleio/dubias)
(`lmfpd-local-core` 0.0.1797917411183). The challenge generator, fingerprint
utilities, JavaScript and WebAssembly ranker, detector decoder, compressed
detector and matching bank metadata are in [src/model_test/dubias](../src/model_test/dubias/).
The [MIT license](../src/model_test/dubias/LICENSE) is included with these assets.
Copyright (c) 2026 xqy2006.

## logitping reference fingerprint bank

`src/data/model_fingerprint_bank.json` is derived from the bundled reference bank in
[logitping](https://github.com/logitping/logitping), release `0.8.0` at commit
`16ee0709c4c352aed611410b5e0b0ce785c703a7`.

The legacy dataset remains in the repository for historical reference.
It is distributed under the MIT License. The original project copyright notice is
preserved below.

> Copyright (c) 2026 logitping contributors
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of
> this software and associated documentation files (the "Software"), to deal in
> the Software without restriction, including without limitation the rights to
> use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
> of the Software, and to permit persons to whom the Software is furnished to do
> so, subject to the following conditions.

The complete MIT license text is available in the upstream `LICENSE` file.
