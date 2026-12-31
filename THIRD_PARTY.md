# Third-party dependencies

Every direct dependency that this repository's manifests (`package.json`, `Cargo.toml` and
`pyproject.toml`) declare, for running and for development, grouped by licence, alphabetical within
each group. Transitive dependencies are not listed; resolve them with your package manager's own
`licenses` command. The versions are the locked ones of 2026-12-30.

The web build carries the licence texts of the packages it contains, transitive ones too, in
`third-party-licenses.txt` (`frontend/apps/web/thirdPartyLicenses.ts`). The phone apps ship that build.

## MIT

1. [`@apollo/client`](https://www.apollographql.com/docs/react/) `4.3.12` — runtime
2. [`@apollo/server`](https://github.com/apollographql/apollo-server#readme) `5.5.5` — runtime
3. [`@as-integrations/express5`](https://github.com/apollo-server-integrations/apollo-server-integration-express5) `1.1.2` — runtime
4. [`@capacitor-community/sqlite`](https://github.com/capacitor-community/sqlite) `8.1.1` — runtime
5. [`@capacitor/android`](https://capacitorjs.com) `8.7.2` — runtime
6. [`@capacitor/app`](https://github.com/ionic-team/capacitor-plugins) `8.1.3` — runtime
7. [`@capacitor/browser`](https://github.com/ionic-team/capacitor-plugins) `8.0.6` — runtime
8. [`@capacitor/camera`](https://github.com/ionic-team/capacitor-plugins) `8.2.10` — runtime
9. [`@capacitor/core`](https://capacitorjs.com) `8.7.2` — runtime
10. [`@capacitor/filesystem`](https://github.com/ionic-team/capacitor-filesystem) `8.1.7` — runtime
11. [`@capacitor/ios`](https://capacitorjs.com) `8.7.2` — runtime
12. [`@capacitor/local-notifications`](https://github.com/ionic-team/capacitor-plugins) `8.3.2` — runtime
13. [`@capacitor/push-notifications`](https://github.com/ionic-team/capacitor-plugins) `8.1.4` — runtime
14. [`@capacitor/splash-screen`](https://github.com/ionic-team/capacitor-plugins) `8.0.3` — runtime
15. [`@capacitor/status-bar`](https://github.com/ionic-team/capacitor-plugins) `8.0.5` — runtime
16. [`@floating-ui/dom`](https://floating-ui.com) `1.8.1` — runtime
17. [`@geoman-io/leaflet-geoman-free`](https://geoman.io) `2.20.9` — runtime
18. [`@hookform/resolvers`](https://react-hook-form.com) `7.0.29` — runtime
19. [`@inquirer/prompts`](https://github.com/SBoudrias/Inquirer.js) `10.0.3` — runtime
20. [`@modelcontextprotocol/sdk`](https://modelcontextprotocol.io) `1.32.3` — runtime
21. [`@nestjs/apollo`](https://github.com/nestjs/graphql#readme) `14.3.0` — runtime
22. [`@nestjs/common`](https://nestjs.com) `12.7.6` — runtime
23. [`@nestjs/core`](https://nestjs.com) `12.7.6` — runtime
24. [`@nestjs/event-emitter`](https://github.com/nestjs/event-emitter) `12.0.4` — runtime
25. [`@nestjs/graphql`](https://github.com/nestjs/graphql) `14.3.0` — runtime
26. [`@nestjs/jwt`](https://github.com/nestjs/jwt) `12.0.6` — runtime
27. [`@nestjs/passport`](https://github.com/nestjs/passport) `12.0.3` — runtime
28. [`@nestjs/platform-express`](https://nestjs.com) `12.7.6` — runtime
29. [`@nestjs/schedule`](https://github.com/nestjs/schedule) `12.0.5` — runtime
30. [`@nestjs/typeorm`](https://github.com/nestjs/typeorm) `12.0.4` — runtime
31. [`@noble/hashes`](https://paulmillr.com/noble/) `2.5.1` — runtime
32. [`@noble/post-quantum`](https://paulmillr.com/noble/) `0.8.1` — runtime
33. [`@radix-ui/react-accordion`](https://radix-ui.com/primitives) `1.3.7` — runtime
34. [`@radix-ui/react-alert-dialog`](https://radix-ui.com/primitives) `1.2.7` — runtime
35. [`@radix-ui/react-aspect-ratio`](https://radix-ui.com/primitives) `1.2.5` — runtime
36. [`@radix-ui/react-avatar`](https://radix-ui.com/primitives) `1.3.6` — runtime
37. [`@radix-ui/react-checkbox`](https://radix-ui.com/primitives) `1.4.7` — runtime
38. [`@radix-ui/react-collapsible`](https://radix-ui.com/primitives) `1.2.7` — runtime
39. [`@radix-ui/react-context-menu`](https://radix-ui.com/primitives) `2.5.2` — runtime
40. [`@radix-ui/react-dialog`](https://radix-ui.com/primitives) `1.3.7` — runtime
41. [`@radix-ui/react-dropdown-menu`](https://radix-ui.com/primitives) `2.3.2` — runtime
42. [`@radix-ui/react-hover-card`](https://radix-ui.com/primitives) `1.3.2` — runtime
43. [`@radix-ui/react-label`](https://radix-ui.com/primitives) `2.1.22` — runtime
44. [`@radix-ui/react-menubar`](https://radix-ui.com/primitives) `1.3.2` — runtime
45. [`@radix-ui/react-navigation-menu`](https://radix-ui.com/primitives) `1.4.7` — runtime
46. [`@radix-ui/react-popover`](https://radix-ui.com/primitives) `1.5.0` — runtime
47. [`@radix-ui/react-progress`](https://radix-ui.com/primitives) `1.2.6` — runtime
48. [`@radix-ui/react-radio-group`](https://radix-ui.com/primitives) `1.5.7` — runtime
49. [`@radix-ui/react-scroll-area`](https://radix-ui.com/primitives) `1.4.6` — runtime
50. [`@radix-ui/react-select`](https://radix-ui.com/primitives) `2.5.2` — runtime
51. [`@radix-ui/react-separator`](https://radix-ui.com/primitives) `1.2.5` — runtime
52. [`@radix-ui/react-slider`](https://radix-ui.com/primitives) `1.7.2` — runtime
53. [`@radix-ui/react-slot`](https://radix-ui.com/primitives) `1.5.5` — runtime
54. [`@radix-ui/react-switch`](https://radix-ui.com/primitives) `1.4.7` — runtime
55. [`@radix-ui/react-tabs`](https://radix-ui.com/primitives) `1.2.7` — runtime
56. [`@radix-ui/react-toggle`](https://radix-ui.com/primitives) `1.2.6` — runtime
57. [`@radix-ui/react-toggle-group`](https://radix-ui.com/primitives) `1.2.7` — runtime
58. [`@radix-ui/react-tooltip`](https://radix-ui.com/primitives) `1.5.2` — runtime
59. [`@react-three/fiber`](https://github.com/pmndrs/react-three-fiber#readme) `9.8.2` — runtime
60. [`@sentry/nestjs`](https://github.com/getsentry/sentry-javascript) `11.29.0` — runtime
61. [`@sentry/react`](https://github.com/getsentry/sentry-javascript) `11.29.0` — runtime
62. [`@tesseract.js-data/eng`](https://github.com/naptha/tessdata) `1.0.0` — runtime
63. [`@tiptap/core`](https://tiptap.dev) `3.35.3` — runtime
64. [`@tiptap/extension-mention`](https://tiptap.dev) `3.35.3` — runtime
65. [`@tiptap/extension-text-style`](https://tiptap.dev) `3.35.3` — runtime
66. [`@tiptap/pm`](https://tiptap.dev) `3.35.3` — runtime
67. [`@tiptap/react`](https://tiptap.dev) `3.35.3` — runtime
68. [`@tiptap/starter-kit`](https://tiptap.dev) `3.35.3` — runtime
69. [`@tiptap/suggestion`](https://tiptap.dev) `3.35.3` — runtime
70. [`adm-zip`](https://github.com/cthackers/adm-zip) `0.6.1` — runtime
71. [`bcrypt`](https://github.com/kelektiv/node.bcrypt.js) `6.0.0` — runtime
72. [`better-sqlite3`](http://github.com/WiseLibs/better-sqlite3) `13.2.0` — runtime
73. [`buffer`](https://github.com/feross/buffer) `6.0.3` — runtime
74. [`capacitor-secure-storage-plugin`](https://github.com/martinkasa/capacitor-secure-storage-plugin) `0.14.2` — runtime
75. [`cli-progress`](https://github.com/npkgz/cli-progress) `3.12.0` — runtime
76. [`clsx`](https://github.com/lukeed/clsx#readme) `2.1.1` — runtime
77. [`cmdk`](https://github.com/pacocoursey/cmdk#readme) `1.1.1` — runtime
78. [`commander`](https://github.com/tj/commander.js#readme) `15.1.0` — runtime
79. [`config`](http://github.com/node-config/node-config.git) `4.4.2` — runtime
80. [`cookie-parser`](https://github.com/expressjs/cookie-parser#readme) `1.4.7` — runtime
81. [`cron`](https://github.com/kelektiv/node-cron) `5.0.1` — runtime
82. [`csv-parse`](https://csv.js.org/parse) `7.0.3` — runtime
83. [`dataloader`](https://github.com/graphql/dataloader) `2.2.3` — runtime
84. [`date-fns`](https://github.com/date-fns/date-fns) `4.4.0` — runtime
85. [`dbmate`](https://github.com/amacneil/dbmate#readme) `2.39.0` — runtime
86. [`dlv`](developit/dlv) `1.1.3` — runtime
87. [`embla-carousel-react`](https://www.embla-carousel.com) `8.6.0` — runtime
88. [`exifr`](https://mutiny.cz/exifr/) `7.1.3` — runtime
89. [`express`](https://expressjs.com/) `5.3.0` — runtime
90. [`fluent-ffmpeg`](https://github.com/fluent-ffmpeg/node-fluent-ffmpeg) `2.1.3` — runtime
91. [`force-graph`](https://github.com/vasturiano/force-graph) `1.52.1` — runtime
92. [`graphql`](https://github.com/graphql/graphql-js) `16.15.0` — runtime
93. [`graphql-query-complexity`](slicknode/graphql-query-complexity) `2.0.0` — runtime
94. [`html-react-parser`](https://github.com/remarkablemark/html-react-parser) `6.1.14` — runtime
95. [`htmlparser2`](https://github.com/fb55/htmlparser2) `12.0.0` — runtime
96. [`i18next`](https://www.i18next.com) `27.2.17` — runtime
97. [`i18next-browser-languagedetector`](https://github.com/i18next/i18next-browser-languageDetector) `8.3.2` — runtime
98. [`input-otp`](https://input-otp.rodz.dev/) `1.5.0` — runtime
99. [`jose`](https://github.com/panva/jose) `6.3.1` — runtime
100. [`jwt-decode`](https://github.com/auth0/jwt-decode#readme) `4.0.0` — runtime
101. [`lottie-react`](https://lottiereact.com) `3.1.2` — runtime
102. [`mime-types`](https://github.com/jshttp/mime-types#readme) `3.0.2` — runtime
103. [`multer`](https://github.com/expressjs/multer#readme) `2.5.0` — runtime
104. [`next-themes`](https://github.com/pacocoursey/next-themes#readme) `0.4.6` — runtime
105. [`ollama`](https://github.com/ollama/ollama-js) `0.6.4` — runtime
106. [`p-limit`](sindresorhus/p-limit) `7.3.3` — runtime
107. [`parse-duration`](https://github.com/jkroso/parse-duration) `2.3.0` — runtime
108. [`passport`](https://www.passportjs.org/) `0.7.0` — runtime
109. [`passport-jwt`](https://github.com/mikenicholson/passport-jwt) `4.0.1` — runtime
110. [`passport-local`](https://github.com/jaredhanson/passport-local) `1.0.0` — runtime
111. [`pdf-lib`](https://pdf-lib.js.org) `1.17.1` — runtime
112. [`pg`](https://github.com/brianc/node-postgres) `8.23.1` — runtime
113. [`pg-boss`](https://github.com/timgit/pg-boss#readme) `12.43.0` — runtime
114. [`pgvector`](https://github.com/pgvector/pgvector-node) `0.3.1` — runtime
115. [`pino`](https://getpino.io) `10.4.0` — runtime
116. [`r3f-forcegraph`](https://github.com/vasturiano/r3f-forcegraph) `1.2.1` — runtime
117. [`react`](https://react.dev/) `19.3.1` — runtime
118. [`react-day-picker`](https://daypicker.dev) `10.0.3` — runtime
119. [`react-dom`](https://react.dev/) `19.3.1` — runtime
120. [`react-dropzone`](https://github.com/react-dropzone/react-dropzone) `20.2.3` — runtime
121. [`react-force-graph-3d`](https://github.com/vasturiano/react-force-graph) `1.30.0` — runtime
122. [`react-hook-form`](https://react-hook-form.com) `7.94.0` — runtime
123. [`react-i18next`](https://github.com/i18next/react-i18next) `18.0.5` — runtime
124. [`react-is`](https://react.dev/) `19.3.1` — runtime
125. [`react-markdown`](https://github.com/remarkjs/react-markdown#readme) `10.1.0` — runtime
126. [`react-resizable-panels`](https://react-resizable-panels.vercel.app/) `4.28.1` — runtime
127. [`react-router-dom`](https://github.com/remix-run/react-router#readme) `7.18.8` — runtime
128. [`react-timeago`](https://github.com/nmn/react-timeago) `8.3.0` — runtime
129. [`recharts`](https://github.com/recharts/recharts) `3.11.3` — runtime
130. [`remark-gfm`](https://github.com/remarkjs/remark-gfm#readme) `4.0.1` — runtime
131. [`sonner`](https://sonner.emilkowal.ski/) `2.0.8` — runtime
132. [`streaming-markdown`](https://thetarnav.github.io/streaming-markdown) `0.2.15` — runtime
133. [`tailwind-merge`](https://github.com/dcastil/tailwind-merge) `3.7.3` — runtime
134. [`three`](https://threejs.org/) `0.188.0` — runtime
135. [`tw-animate-css`](https://github.com/Wombosvideo/tw-animate-css#readme) `1.5.0` — runtime
136. [`typeorm`](https://typeorm.io) `1.1.4` — runtime
137. [`undici`](https://undici.nodejs.org) `8.14.1` — runtime
138. [`uuid`](https://github.com/uuidjs/uuid#readme) `14.0.3` — runtime
139. [`vaul`](https://vaul.emilkowal.ski/) `1.1.2` — runtime
140. [`xml2js`](https://github.com/Leonidas-from-XIV/node-xml2js) `0.6.2` — runtime
141. [`zod`](https://zod.dev) `4.6.7` — runtime
142. [`gtk`](https://gtk-rs.org/) `0.18.2` — runtime — cargo
143. [`open`](https://github.com/Byron/open-rs) `5.4.5` — runtime — cargo
144. [`tokio`](https://tokio.rs) `1.55.0` — runtime — cargo
145. [`webview2-com`](https://github.com/wravery/webview2-rs) `0.39.1` — runtime — cargo
146. [`zip`](https://github.com/zip-rs/zip2) `9.10.1` — runtime — cargo
147. [`fastapi`](https://github.com/fastapi/fastapi) `0.168.5` — runtime — pypi
148. [`markitdown`](https://github.com/microsoft/markitdown) `0.1.5` — runtime — pypi
149. [`onnxruntime`](https://onnxruntime.ai) `1.32.0` — runtime — pypi
150. [`onnxruntime-gpu`](https://onnxruntime.ai) `1.32.0` — runtime — pypi
151. [`onnxscript`](https://microsoft.github.io/onnxscript/) `0.7.2` — runtime — pypi
152. [`pydantic`](https://github.com/pydantic/pydantic) `2.14.4` — runtime — pypi
153. [`pydantic-ai`](https://pydantic.dev/docs/ai/) `2.84.0` — runtime — pypi
154. [`pydantic-settings`](https://github.com/pydantic/pydantic-settings) `2.16.4` — runtime — pypi
155. [`pyjwt`](https://github.com/jpadilla/pyjwt) `2.15.1` — runtime — pypi
156. [`python-pptx`](https://github.com/scanny/python-pptx) `1.0.2` — runtime — pypi
157. [`pytz`](https://pythonhosted.org/pytz) `2026.6` — runtime — pypi
158. [`sentry-sdk`](https://github.com/getsentry/sentry-python) `2.78.0` — runtime — pypi
159. [`sqlalchemy`](https://www.sqlalchemy.org) `2.1.10` — runtime — pypi
160. [`@capacitor/cli`](https://capacitorjs.com) `8.7.2` — dev
161. [`@eslint/js`](https://eslint.org) `10.0.1` — dev
162. [`@graphql-codegen/cli`](https://github.com/dotansimha/graphql-code-generator#readme) `6.3.1` — dev
163. [`@graphql-codegen/client-preset`](https://github.com/dotansimha/graphql-code-generator) `5.3.0` — dev
164. [`@graphql-codegen/fragment-matcher`](https://github.com/dotansimha/graphql-code-generator) `6.0.1` — dev
165. [`@graphql-typed-document-node/core`](git@github.com:dotansimha/graphql-typed-document-node) `3.3.0` — dev
166. [`@nestjs/cli`](https://github.com/nestjs/nest-cli#readme) `12.1.0` — dev
167. [`@nestjs/schematics`](https://github.com/nestjs/schematics#readme) `12.1.0` — dev
168. [`@nestjs/testing`](https://nestjs.com) `12.7.6` — dev
169. [`@noble/curves`](https://paulmillr.com/noble/) `2.5.2` — dev
170. [`@storybook/addon-a11y`](https://github.com/storybookjs/storybook) `11.1.0` — dev
171. [`@storybook/addon-docs`](https://github.com/storybookjs/storybook) `11.1.0` — dev
172. [`@storybook/react`](https://github.com/storybookjs/storybook) `11.1.0` — dev
173. [`@storybook/react-vite`](https://github.com/storybookjs/storybook) `11.1.0` — dev
174. [`@swc/jest`](https://github.com/swc-project/pkgs) `0.2.39` — dev
175. [`@tailwindcss/typography`](https://github.com/tailwindlabs/tailwindcss-typography#readme) `0.5.20` — dev
176. [`@tailwindcss/vite`](https://tailwindcss.com) `4.2.4` — dev
177. [`@testing-library/dom`](https://github.com/testing-library/dom-testing-library#readme) `10.4.2` — dev
178. [`@testing-library/jest-dom`](https://github.com/testing-library/jest-dom#readme) `8.0.0` — dev
179. [`@testing-library/react`](https://github.com/testing-library/react-testing-library#readme) `16.3.3` — dev
180. [`@types/adm-zip`](https://github.com/DefinitelyTyped/DefinitelyTyped) `0.6.0` — dev
181. [`@types/bcrypt`](https://github.com/DefinitelyTyped/DefinitelyTyped) `6.0.0` — dev
182. [`@types/better-sqlite3`](https://github.com/DefinitelyTyped/DefinitelyTyped) `9.6.0` — dev
183. [`@types/cli-progress`](https://github.com/DefinitelyTyped/DefinitelyTyped) `3.11.6` — dev
184. [`@types/config`](https://github.com/DefinitelyTyped/DefinitelyTyped) `4.4.0` — dev
185. [`@types/cookie-parser`](https://github.com/DefinitelyTyped/DefinitelyTyped) `1.4.10` — dev
186. [`@types/d3-force`](https://github.com/DefinitelyTyped/DefinitelyTyped) `3.0.10` — dev
187. [`@types/dlv`](https://github.com/DefinitelyTyped/DefinitelyTyped) `1.1.5` — dev
188. [`@types/express`](https://github.com/DefinitelyTyped/DefinitelyTyped) `5.0.6` — dev
189. [`@types/fluent-ffmpeg`](https://github.com/DefinitelyTyped/DefinitelyTyped) `2.1.28` — dev
190. [`@types/graphql-query-complexity`](https://github.com/slicknode/graphql-query-complexity) `0.2.1` — dev
191. [`@types/jest`](https://github.com/DefinitelyTyped/DefinitelyTyped) `30.0.0` — dev
192. [`@types/leaflet`](https://github.com/DefinitelyTyped/DefinitelyTyped) `1.9.23` — dev
193. [`@types/mime-types`](https://github.com/DefinitelyTyped/DefinitelyTyped) `3.0.1` — dev
194. [`@types/multer`](https://github.com/DefinitelyTyped/DefinitelyTyped) `2.3.0` — dev
195. [`@types/node`](https://github.com/DefinitelyTyped/DefinitelyTyped) `26.6.12` — dev
196. [`@types/passport`](https://github.com/DefinitelyTyped/DefinitelyTyped) `1.0.17` — dev
197. [`@types/passport-jwt`](https://github.com/DefinitelyTyped/DefinitelyTyped) `4.0.2` — dev
198. [`@types/passport-local`](https://github.com/DefinitelyTyped/DefinitelyTyped) `1.0.38` — dev
199. [`@types/pg`](https://github.com/DefinitelyTyped/DefinitelyTyped) `8.23.1` — dev
200. [`@types/react`](https://github.com/DefinitelyTyped/DefinitelyTyped) `19.3.4` — dev
201. [`@types/react-dom`](https://github.com/DefinitelyTyped/DefinitelyTyped) `19.3.0` — dev
202. [`@types/react-router-dom`](https://github.com/DefinitelyTyped/DefinitelyTyped) `5.3.3` — dev
203. [`@types/supertest`](https://github.com/DefinitelyTyped/DefinitelyTyped) `7.2.1` — dev
204. [`@types/three`](https://github.com/DefinitelyTyped/DefinitelyTyped) `0.188.0` — dev
205. [`@types/web-push`](https://github.com/DefinitelyTyped/DefinitelyTyped) `3.6.4` — dev
206. [`@types/xml2js`](https://github.com/DefinitelyTyped/DefinitelyTyped) `0.4.14` — dev
207. [`@vitejs/plugin-react`](https://github.com/vitejs/vite-plugin-react) `6.4.0` — dev
208. [`@vitejs/plugin-react-swc`](https://github.com/vitejs/vite-plugin-react) `4.3.3` — dev
209. [`@vitest/coverage-v8`](https://vitest.dev/guide/coverage) `5.1.2` — dev
210. [`autoprefixer`](https://github.com/postcss/autoprefixer#readme) `10.7.1` — dev
211. [`deepmerge`](https://github.com/TehShrike/deepmerge) `4.3.1` — dev
212. [`dependency-cruiser`](https://github.com/sverweij/dependency-cruiser) `18.9.1` — dev
213. [`eslint`](https://eslint.org) `10.17.0` — dev
214. [`eslint-config-prettier`](https://github.com/prettier/eslint-config-prettier#readme) `10.2.0` — dev
215. [`eslint-plugin-import`](https://github.com/import-js/eslint-plugin-import) `2.32.0` — dev
216. [`globals`](https://github.com/sindresorhus/globals#readme) `17.15.1` — dev
217. [`husky`](https://github.com/typicode/husky#readme) `9.1.7` — dev
218. [`jest`](https://jestjs.io/) `30.5.2` — dev
219. [`jest-util`](https://github.com/jestjs/jest) `30.5.1` — dev
220. [`jsdom`](https://github.com/jsdom/jsdom#readme) `31.3.0` — dev
221. [`lemmascript`](https://lemmascript.org) `0.6.24` — dev
222. [`lint-staged`](https://github.com/lint-staged/lint-staged#readme) `17.7.1` — dev
223. [`nodemon`](https://nodemon.io) `3.1.14` — dev
224. [`oxlint`](https://oxc.rs/docs/guide/usage/linter) `1.99.0` — dev
225. [`pino-pretty`](https://github.com/pinojs/pino-pretty#readme) `13.2.0` — dev
226. [`postcss`](https://postcss.org/) `8.5.35` — dev
227. [`prettier`](https://prettier.io) `3.10.3` — dev
228. [`prop-types`](facebook/prop-types) `15.8.1` — dev
229. [`storybook`](https://storybook.js.org) `11.1.0` — dev
230. [`strip-literal`](https://github.com/antfu/strip-literal#readme) `4.0.0` — dev
231. [`supertest`](https://github.com/ladjs/supertest#readme) `7.3.2` — dev
232. [`tailwindcss`](https://tailwindcss.com) `4.2.4` — dev
233. [`ts-node`](https://typestrong.org/ts-node) `10.9.2` — dev
234. [`tsc-alias`](https://github.com/justkey007/tsc-alias.git) `1.9.12` — dev
235. [`tsconfig-paths`](https://github.com/dividab/tsconfig-paths) `4.2.0` — dev
236. [`tsup`](https://tsup.egoist.dev/) `9.0.0` — dev
237. [`tsx`](https://tsx.hirok.io) `4.23.16` — dev
238. [`typedoc-plugin-markdown`](https://typedoc-plugin-markdown.org) `4.14.1` — dev
239. [`typescript-eslint`](https://typescript-eslint.io/packages/typescript-eslint) `8.77.0` — dev
240. [`vite`](https://vite.dev) `8.4.6` — dev
241. [`vite-plugin-pwa`](https://github.com/vite-pwa/vite-plugin-pwa#readme) `2.0.0` — dev
242. [`vitest`](https://vitest.dev) `5.1.2` — dev
243. [`mypy`](https://www.mypy-lang.org/) `2.5.0` — dev — pypi
244. [`pytest`](https://docs.pytest.org/en/latest/) `9.2.0` — dev — pypi
245. [`pytest-cov`](https://github.com/pytest-dev/pytest-cov) `7.1.0` — dev — pypi
246. [`ruff`](https://github.com/astral-sh/ruff) `0.17.8` — dev — pypi

## Apache-2.0

1. [`@aws-sdk/client-s3`](https://github.com/aws/aws-sdk-js-v3) `3.1197.0` — runtime
2. [`@aws-sdk/s3-request-presigner`](https://github.com/aws/aws-sdk-js-v3) `3.1197.0` — runtime
3. [`@capacitor-mlkit/barcode-scanning`](https://capawesome.io/plugins/mlkit/barcode-scanning) `8.2.2` — runtime
4. [`@opentelemetry/api`](https://github.com/open-telemetry/opentelemetry-js/tree/main/api) `1.10.0` — runtime
5. [`@powersync/attachments`](https://docs.powersync.com) `2.4.3` — runtime
6. [`@powersync/capacitor`](https://github.com/powersync-ja/powersync-js) `0.7.0`, `0.5.3` — runtime
7. [`@powersync/common`](https://docs.powersync.com) `1.58.0` — runtime
8. [`@powersync/react`](https://docs.powersync.com) `1.10.0` — runtime
9. [`@powersync/web`](https://docs.powersync.com) `1.39.2` — runtime
10. [`class-variance-authority`](https://github.com/joe-bell/cva#readme) `0.7.1` — runtime
11. [`google-auth-library`](googleapis/google-auth-library-nodejs) `11.4.1` — runtime
12. [`googleapis`](googleapis/google-api-nodejs-client) `191.0.0` — runtime
13. [`openai`](https://github.com/openai/openai-node#readme) `7.82.1` — runtime
14. [`reflect-metadata`](https://github.com/rbuckton/reflect-metadata) `0.2.2` — runtime
15. [`rxjs`](https://rxjs.dev) `7.8.2` — runtime
16. [`tesseract.js`](https://github.com/naptha/tesseract.js) `7.0.0` — runtime
17. [`tesseract.js-core`](https://github.com/naptha/tesseract.js-core) `7.0.0` — runtime
18. [`asyncpg`](https://github.com/MagicStack/asyncpg) `0.32.0` — runtime — pypi
19. [`huggingface-hub`](https://github.com/huggingface/huggingface_hub) `2.8.0` — runtime — pypi
20. [`onnx`](https://onnx.ai/) `1.24.0` — runtime — pypi
21. [`python-multipart`](https://github.com/Kludex/python-multipart) `0.0.37` — runtime — pypi
22. [`requests`](https://github.com/psf/requests) `2.34.2` — runtime — pypi
23. [`tenacity`](https://github.com/jd/tenacity) `9.1.4` — runtime — pypi
24. [`@playwright/test`](https://playwright.dev) `1.66.1` — dev
25. [`@swc/core`](https://swc.rs) `1.16.32` — dev
26. [`playwright`](https://playwright.dev) `1.66.1` — dev
27. [`typedoc`](https://typedoc.org) `0.28.20` — dev
28. [`typescript`](https://www.typescriptlang.org/) `5.9.3` — dev
29. [`pytest-asyncio`](https://github.com/pytest-dev/pytest-asyncio) `1.5.0` — dev — pypi

## MIT OR Apache-2.0

1. [`chrono`](https://github.com/chronotope/chrono) `0.4.46` — runtime — cargo
2. [`env_logger`](https://github.com/rust-cli/env_logger) `0.11.13` — runtime — cargo
3. [`flate2`](https://github.com/rust-lang/flate2-rs) `1.1.11` — runtime — cargo
4. [`log`](https://github.com/rust-lang/log) `0.4.35` — runtime — cargo
5. [`reqwest`](https://github.com/seanmonstar/reqwest) `0.13.4`, `0.12.28` — runtime — cargo
6. [`serde`](https://serde.rs) `1.0.230` — runtime — cargo
7. [`serde_json`](https://github.com/serde-rs/json) `1.0.157` — runtime — cargo
8. [`sha2`](https://github.com/RustCrypto/hashes) `0.11.3`, `0.10.9` — runtime — cargo
9. [`tar`](https://github.com/composefs/tar-rs) `0.4.47` — runtime — cargo
10. [`tempfile`](https://stebalien.com/projects/tempfile-rs/) `3.27.0` — runtime — cargo
11. [`tiny_http`](https://github.com/tiny-http/tiny-http) `0.12.0` — runtime — cargo
12. [`windows-core`](https://github.com/microsoft/windows-rs) `0.62.2` — runtime — cargo
13. [`structlog`](https://www.structlog.org/) `26.1.0` — runtime — pypi

## Apache-2.0 OR MIT

1. [`slh-dsa`](https://github.com/RustCrypto/signatures/tree/master/slh-dsa) `0.2.0` — runtime — cargo
2. [`tauri`](https://tauri.app/) `2.12.5` — runtime — cargo
3. [`tauri-build`](https://tauri.app/) `2.7.4` — runtime — cargo
4. [`tauri-plugin-deep-link`](https://github.com/tauri-apps/plugins-workspace) `2.6.3` — runtime — cargo
5. [`tauri-plugin-opener`](https://github.com/tauri-apps/plugins-workspace) `2.7.3` — runtime — cargo
6. [`tauri-plugin-single-instance`](https://github.com/tauri-apps/plugins-workspace) `2.5.5` — runtime — cargo
7. [`uuid`](https://github.com/uuid-rs/uuid) `1.30.0` — runtime — cargo
8. [`@tauri-apps/cli`](https://github.com/tauri-apps/tauri#readme) `2.13.1` — dev

## ISC

1. [`d3-force`](https://d3js.org/d3-force/) `3.0.1` — runtime
2. [`lucide-react`](https://lucide.dev) `1.96.0` — runtime
3. [`qrcode.react`](http://zpao.github.io/qrcode.react) `4.2.0` — runtime
4. [`eslint-import-resolver-typescript`](https://github.com/import-js/eslint-import-resolver-typescript#readme) `4.4.6` — dev
5. [`knip`](https://knip.dev) `6.58.0` — dev
6. [`yaml`](https://eemeli.org/yaml/) `2.9.1` — dev

## BlueOak-1.0.0

1. [`tar`](https://github.com/isaacs/node-tar) `8.2.3` — runtime
2. [`rimraf`](https://github.com/isaacs/rimraf) `6.1.6` — dev

## BSD-2-Clause

1. [`dotenv`](https://github.com/motdotla/dotenv#readme) `18.0.10` — runtime
2. [`entities`](https://github.com/fb55/entities) `9.0.0` — runtime
3. [`leaflet`](https://leafletjs.com/) `1.9.4` — runtime
4. [`nest-asyncio`](https://github.com/erdewit/nest_asyncio) `1.6.0` — runtime — pypi
5. [`@yarnpkg/pnpify`](https://github.com/yarnpkg/berry) `4.1.8` — dev
6. [`@yarnpkg/sdks`](https://github.com/yarnpkg/berry) `3.3.2` — dev

## BSD-3-Clause

1. [`rrule`](https://github.com/jakubroztocil/rrule) `2.8.1` — runtime
2. [`zstd`](https://github.com/gyscos/zstd-rs) `0.14.6` — runtime — cargo
3. [`httpx`](https://github.com/encode/httpx) `0.29.0` — runtime — pypi
4. [`python-dateutil`](https://github.com/dateutil/dateutil) `4.0.0` — runtime — pypi
5. [`python-dotenv`](https://github.com/theskumar/python-dotenv) `1.2.5` — runtime — pypi
6. [`scikit-learn`](https://scikit-learn.org) `1.9.1` — runtime — pypi
7. [`uvicorn`](https://uvicorn.dev/) `0.58.0` — runtime — pypi
8. [`istanbul-lib-coverage`](https://istanbul.js.org/) `3.2.2` — dev

## MPL-2.0

> Reciprocal licence — see [NOTICE.md](NOTICE.md).

1. [`@knight-lab/timelinejs`](https://timeline.knightlab.com) `3.9.13` — runtime
2. [`web-push`](https://github.com/web-push-libs/web-push#readme) `3.6.7` — runtime

## (Apache-2.0 OR MIT)

1. [`@swc/register`](https://github.com/swc-project/register#readme) `0.1.10` — dev

## (MPL-2.0 OR Apache-2.0)

> Reciprocal licence — see [NOTICE.md](NOTICE.md).

1. [`dompurify`](https://github.com/cure53/DOMPurify) `3.5.2` — runtime

## Apache-2.0 AND ISC

1. [`ring`](https://github.com/briansmith/ring) `0.17.14` — runtime — cargo

## Apache-2.0 AND Apache-2.0 WITH LLVM-exception AND BSD-2-Clause AND BSD-3-Clause AND BSL-1.0 AND MIT

1. [`torch`](https://pytorch.org) `2.13.0` — runtime — pypi

## OFL-1.1

1. [`@fontsource/manrope`](https://fontsource.org/fonts/manrope) `5.3.2` — runtime

## LGPL with exceptions

> Reciprocal licence — see [NOTICE.md](NOTICE.md).

1. [`psycopg2-binary`](https://psycopg.org/) `2.9.13` — runtime — pypi

## BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0

1. [`numpy`](https://numpy.org) `2.5.1`, `2.4.6` — runtime — pypi

## not declared in package metadata

1. [`@journeyapps/wa-sqlite`](https://github.com/powersync-ja/wa-sqlite) `2.0.11` — runtime

## first-party (internal)

1. [`@ci/capacitor-app-lock`](https://github.com/companionintelligence/CI-Server) `0.0.0` — runtime
2. [`@ci/capacitor-local-hub`](https://github.com/companionintelligence/CI-Server) `0.0.0` — runtime
3. [`@ci/capacitor-local-llm`](https://github.com/companionintelligence/CI-Server) `0.0.0` — runtime
4. [`@ci/capacitor-speech`](https://github.com/companionintelligence/CI-Server) `0.0.0` — runtime
5. [`@ci/capture`](https://github.com/companionintelligence/CI-Server) `workspace:*` — runtime
6. [`@ci/common`](https://github.com/companionintelligence/CI-Server) `workspace:*` — runtime
7. [`@ci/editor`](https://github.com/companionintelligence/CI-Server) `workspace:*` — runtime
8. [`@ci/shadcn`](https://github.com/companionintelligence/CI-Server) `workspace:*` — runtime
9. [`@ci/tool-core`](https://github.com/companionintelligence/CI-Server) `workspace:^` — runtime
10. [`@companionintelligence/tokens`](https://github.com/companionintelligence/CI-Server) `^1.0.0` — runtime
11. [`@companionintelligence/assets`](https://github.com/companionintelligence/CI-Server) `^1.0.0` — dev
12. [`@companionintelligence/config`](https://github.com/companionintelligence/CI-Server) `^1.0.0` — dev

---

_This list began with [`scripts/generate-attribution.mjs`](https://github.com/companionintelligence/CI-Engineering/blob/main/scripts/generate-attribution.mjs), which reads only `package.json` files and writes the newest versions, not the locked ones. Edit it by hand: `scripts/third-party.test.ts` names what is missing._
