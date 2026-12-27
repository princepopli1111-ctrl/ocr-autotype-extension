# Third-party components

Everything below is bundled in this folder and runs on your computer. Nothing is downloaded or sent anywhere at run time.

## ONNX Runtime Web 1.31.1

- Files: `vendor/onnxruntime/ort.wasm.min.js`, `ort-wasm-simd-threaded.mjs`, `ort-wasm-simd-threaded.wasm`
- Source: npm package `onnxruntime-web` — https://github.com/microsoft/onnxruntime
- Licence: MIT

```
MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## PaddleOCR English recognition models

- `models/en_PP-OCRv5_mobile_rec.onnx` and `models/en_PP-OCRv5_dict.txt` — PP-OCRv5 English mobile recognition model, ONNX export from the Hugging Face repository `monkt/paddleocr-onnx` (languages/english).
- `models/en_PP-OCRv4_mobile_rec.onnx` — PP-OCRv4 English mobile recognition model, ONNX export from the RapidOCR project (RapidAI, release v3.4.0 on ModelScope).
- `models/en_PP-OCRv4_dict.txt` — `en_dict.txt` from PaddleOCR.
- Original project: PaddleOCR by PaddlePaddle — https://github.com/PaddlePaddle/PaddleOCR
- Licence: Apache License 2.0 — https://www.apache.org/licenses/LICENSE-2.0

If you redistribute this extension (for example on the Chrome Web Store), include the full text of the Apache License 2.0 alongside these model files.
