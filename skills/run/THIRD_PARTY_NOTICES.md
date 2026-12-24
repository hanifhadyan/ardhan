# Third-party notices for the run skills

Each file under `skills/run/core/`, `skills/run/stack/`, `skills/run/design/` and `skills/run/review/` is a merged and shortened text, not a plain copy. Refresh from upstream is by hand.
The licence texts are copied verbatim at the end of this file.

Upstream checked on 2026-11-24:
- ECC: https://github.com/affaan-m/ECC, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- caveman: https://github.com/JuliusBrussee/caveman, commit 47c61be2d10a354f0c5cbe2b90959d24c06b16c6 (Caveman 3.0.0 or later)
- superpowers: https://github.com/obra/superpowers, release 7.0.2 (the Hermes copy of systematic-debugging says "adapted from obra/superpowers")
- Hermes: https://github.com/NousResearch/hermes-agent, commit 95d970a7521c8fe1244544b666bf05a0f43fadbd (adds the feedback loop, repro shrinking and ranked hypotheses to systematic-debugging)
- vercel-labs/agent-skills: https://github.com/vercel-labs/agent-skills, commit 5a37a6329fbad3666c3207392a6a7c0110e92efb (stack tier)
- supabase/agent-skills: https://github.com/supabase/agent-skills, commit c9be0e931b7930f7d02126d04774d904c381e7d7 (stack tier)
- dotnet/skills: https://github.com/dotnet/skills, commit cc3964231c1c89ed1df22801682ab9458b58f219 (stack tier)
- pbakaus/impeccable: https://github.com/pbakaus/impeccable, commit b49177d32788f2dc585c42831d845dacf1ebed2c (design tier)
- expo/skills: https://github.com/expo/skills, commit 88d9bd79f3fa8452a778fbac65bae162c0b32ce4 (design tier)
- shadcn-ui/ui: https://github.com/shadcn-ui/ui, commit 055aa6b7837b1808456a24beb4c97a677864aa82 (design tier)
- mattpocock/skills: https://github.com/mattpocock/skills, commit d65391149dbb5fe76478e76fa8d5122b2aa5a70e (core tier: resolve-conflicts, debugging, tdd)
- getsentry/skills: https://github.com/getsentry/skills, commit a582c51ee29d0f35e6ac321340796f77d43da733 (core tier: security-review, review-lenses)
- vercel-labs/web-interface-guidelines: https://github.com/vercel-labs/web-interface-guidelines, commit 434b7f91364665f2f733b310ec54809bf8f37937 (review tier: ui)
- github/awesome-copilot: https://github.com/github/awesome-copilot, commit 93fc8b9ee3ef56b9b5e7261e6ce92d314cb2c1cf (review tier: ui)
- jakubkrehel/skills: https://github.com/jakubkrehel/skills, commit 672ae44ace6aaed65b86cbb1e2fd6fbea0e79578 (design tier: ui-principles)
- ibelick/ui-skills: https://github.com/ibelick/ui-skills, commit 49289efa4ce27c3c174f9c90731c6ce4013830eb (design tier: ui-principles)
- dammyjay93/interface-design: https://github.com/dammyjay93/interface-design, commit 2f9be3206855bcb2d1d0af262c8bae25cba6658d (design tier: ui-principles)

The stack files also cite the ECC commit above. The review files also cite the pbakaus/impeccable commit above.

caveman is Apache-2.0 since 921eab8a (Caveman 3.0.0), which relicensed the whole repo. Its NOTICE says "Copyright 2026 Julius Brussee". The pre-3.0.0 MIT
release is not used here.

## Files

### core/acceptance-criteria.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/intent-driven-development/SKILL.md`
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: shortened. The agent-checkable versus manual split is new text.

### core/search-first.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/search-first/SKILL.md`
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: merged with the local `search-first` copy (itself adapted from ECC), shortened.

### core/tdd.md
- Upstream: https://github.com/affaan-m/ECC, paths `skills/tdd-workflow/SKILL.md` and `skills/ai-regression-testing/SKILL.md`; https://github.com/mattpocock/skills, path `skills/engineering/diagnosing-bugs/SKILL.md`, commit d65391149dbb5fe76478e76fa8d5122b2aa5a70e (the seam rule)
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa; Copyright (c) 2026 Matt Pocock (mattpocock/skills)
- Changes: merged, code samples dropped, shortened. The regression-test seam rule is added.

### core/minimal-implementation.md
- Upstream: new. The local `minimal-implementation` copy carries no origin or licence, and no ECC or caveman text matches it.
- Licence: MIT (this repository's own, see `package.json`)
- Notice: none, no upstream

### core/surgical-patch.md
- Upstream: https://github.com/JuliusBrussee/caveman, path `skills/surgical-patch/SKILL.md`
- Licence: Apache-2.0
- Notice: Copyright 2026 Julius Brussee
- Changes: repair-round notes added.

### core/safe-refactor.md
- Upstream: https://github.com/JuliusBrussee/caveman, path `skills/safe-refactor/SKILL.md`
- Licence: Apache-2.0
- Notice: Copyright 2026 Julius Brussee
- Changes: one line added about callers and imports.

### core/debugging.md
- Upstream: https://github.com/obra/superpowers, path `skills/systematic-debugging/SKILL.md`; https://github.com/NousResearch/hermes-agent, path `skills/software-development/systematic-debugging/SKILL.md` (the Hermes copy, commit 95d970a752 added the feedback loop, repro shrinking and ranked hypotheses); https://github.com/JuliusBrussee/caveman, path `skills/investigate-first/SKILL.md`; and https://github.com/mattpocock/skills, path `skills/engineering/diagnosing-bugs/SKILL.md`, commit d65391149dbb5fe76478e76fa8d5122b2aa5a70e
- Licence: MIT (superpowers, Hermes and mattpocock parts), Apache-2.0 (caveman part)
- Notice: Copyright (c) 2025 Jesse Vincent (superpowers); Copyright (c) 2025 Nous Research (Hermes); Copyright 2026 Julius Brussee (caveman); Copyright (c) 2026 Matt Pocock (mattpocock/skills)
- Changes: cut from 14 KB, tool-specific parts removed, merged. The redaction rule, the performance baseline and the regression-test seam rule are added.

### core/review-lenses.md
- Upstream: https://github.com/affaan-m/ECC, paths `agents/silent-failure-hunter.md`, `agents/pr-test-analyzer.md` and `commands/orch-review.md`; https://github.com/getsentry/skills, path `skills/find-bugs/SKILL.md`, commit a582c51ee29d0f35e6ac321340796f77d43da733 (the bug classes)
- Licence: MIT (ECC parts), Apache-2.0 (Sentry part)
- Notice: Copyright (c) 2026 Affaan Mustafa; Copyright 2025 Functional Software, Inc. dba Sentry (getsentry/skills)
- Changes: merged and shortened. The evidence rule for a blocking finding follows `orch-review`; the wording is new. The bug-class lens is adapted from `find-bugs`.

### core/security-review.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/security-review/SKILL.md`; https://github.com/getsentry/skills, path `skills/find-bugs/SKILL.md`, commit a582c51ee29d0f35e6ac321340796f77d43da733 (the bug classes)
- Licence: MIT (ECC part), Apache-2.0 (Sentry part)
- Notice: Copyright (c) 2026 Affaan Mustafa; Copyright 2025 Functional Software, Inc. dba Sentry (getsentry/skills)
- Changes: merged with the local `security-review` copy (adapted from ECC), shortened. The bug-class list is adapted from `find-bugs`.

### core/resolve-conflicts.md
- Upstream: https://github.com/mattpocock/skills, path `docs/engineering/resolving-merge-conflicts.md`, commit d65391149dbb5fe76478e76fa8d5122b2aa5a70e
- Licence: MIT
- Notice: Copyright (c) 2026 Matt Pocock
- Changes: adapted and shortened. The abort and finish steps are cut; the harness owns them. The rule to use only ticket references already in the MR text is new.

### stack/go.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/golang-patterns/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: merged and shortened.

### stack/python.md
- Upstream: https://github.com/affaan-m/ECC, paths `skills/python-patterns/SKILL.md` and `skills/python-testing/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: merged and shortened.

### stack/sql-migrations.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/database-migrations/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53; https://github.com/supabase/agent-skills, path `skills/supabase-postgres-best-practices/SKILL.md`, commit c9be0e931b7930f7d02126d04774d904c381e7d7
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa (ECC); Copyright (c) 2026 Supabase (supabase/agent-skills)
- Changes: merged and shortened.

### stack/api.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/api-design/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: merged and shortened.

### stack/deploy.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/deployment-patterns/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: merged and shortened.

### stack/laravel.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/laravel-patterns/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: merged and shortened.

### stack/dotnet.md
- Upstream: https://github.com/dotnet/skills, path `plugins/dotnet-aspnetcore/skills/dotnet-webapi/SKILL.md`, commit cc3964231c1c89ed1df22801682ab9458b58f219; https://github.com/affaan-m/ECC, path `skills/dotnet-patterns/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) .NET Foundation and Contributors (dotnet/skills); Copyright (c) 2026 Affaan Mustafa (ECC)
- Changes: merged and shortened.

### stack/vue.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/vue-patterns/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: shortened.

### stack/react.md
- Upstream: https://github.com/vercel-labs/agent-skills, paths `skills/react-best-practices/SKILL.md` and `skills/composition-patterns/SKILL.md`, commit 5a37a6329fbad3666c3207392a6a7c0110e92efb
- Licence: MIT (stated only in each SKILL.md frontmatter as `license: MIT`; the upstream repo has no LICENSE file)
- Notice: none. The upstream repo has no copyright line, so none is invented here.
- Changes: merged and shortened.

### stack/react-native.md
- Upstream: https://github.com/vercel-labs/agent-skills, path `skills/react-native-skills/SKILL.md` and its `rules/`, commit 5a37a6329fbad3666c3207392a6a7c0110e92efb
- Licence: MIT (stated only in the SKILL.md frontmatter as `license: MIT`; the upstream repo has no LICENSE file)
- Notice: none. The upstream repo has no copyright line, so none is invented here.
- Changes: shortened.

### stack/e2e.md
- Upstream: https://github.com/affaan-m/ECC, path `skills/e2e-testing/SKILL.md`, commit 4adeee6732a12d1540f49a4d50a38ce8c97f9a53
- Licence: MIT
- Notice: Copyright (c) 2026 Affaan Mustafa
- Changes: shortened.

### design/craft-floor.md
- Upstream: https://github.com/pbakaus/impeccable, paths `skill/reference/craft-floor.md` and the Modes section of `skill/SKILL.src.md`, commit b49177d32788f2dc585c42831d845dacf1ebed2c
- Licence: Apache-2.0
- Notice: Copyright 2025 Paul Bakaus (the upstream NOTICE.md is copied below)
- Changes: shortened and merged. The setup, command, hook and script references are removed, and the rule tags with them; the Modes text is cut down; the redesign-versus-refinement paragraph is rewritten from `SKILL.src.md`. This file is modified from the upstream.

### design/expo-native-ui.md
- Upstream: https://github.com/expo/skills, path `plugins/expo/skills/expo-native-ui/SKILL.md`, commit 88d9bd79f3fa8452a778fbac65bae162c0b32ce4
- Licence: MIT
- Notice: Copyright (c) 2025-present 650 Industries, Inc. (aka Expo)
- Changes: cut from 12 KB to layout, styling and controls. The run-the-app section, the references list, the feedback command and every pointer to another skill are removed.

### design/shadcn.md
- Upstream: https://github.com/shadcn-ui/ui, path `skills/shadcn/SKILL.md`, commit 055aa6b7837b1808456a24beb4c97a677864aa82
- Licence: MIT
- Notice: Copyright (c) 2023 shadcn
- Changes: cut from 22 KB to component use, composition and styling rules. The command-injected project context, the preset and design-system workflows and the links to the rule files are removed; the CLI part is conditional on the brief allowing commands.

### design/match-existing-ui.md
- Upstream: new. No upstream text.
- Licence: MIT (this repository's own, see `package.json`)
- Notice: none, no upstream

### design/ui-principles.md
- Upstream: https://github.com/jakubkrehel/skills, skills `better-layout`, `better-colors`, `better-accessibility` and `better-writing`, commit 672ae44ace6aaed65b86cbb1e2fd6fbea0e79578; https://github.com/ibelick/ui-skills, skill `baseline-ui`, commit 49289efa4ce27c3c174f9c90731c6ce4013830eb; https://github.com/dammyjay93/interface-design, `SKILL.md` section "Visual Hierarchy", commit 2f9be3206855bcb2d1d0af262c8bae25cba6658d
- Licence: MIT
- Notice: Copyright (c) 2026 Jakub Krehel; Copyright (c) 2026 Julien Thibeaut; Copyright (c) 2026 Damola Akinleye
- Changes: merged, shortened and rewritten for any stack, plus rules from this repository's own runs and its own motion placement guide (the Motion section is new). The tool, command and stack-specific parts are removed. This file is modified from the upstream.

### review/ui.md
- Upstream: https://github.com/vercel-labs/web-interface-guidelines, path `command.md`, commit 434b7f91364665f2f733b310ec54809bf8f37937; https://github.com/pbakaus/impeccable, path `skill/reference/audit.md`, commit b49177d32788f2dc585c42831d845dacf1ebed2c; https://github.com/github/awesome-copilot, path `skills/web-design-reviewer/references/visual-checklist.md`, commit 93fc8b9ee3ef56b9b5e7261e6ce92d314cb2c1cf
- Licence: MIT (vercel-labs/web-interface-guidelines, github/awesome-copilot) and Apache-2.0 (pbakaus/impeccable)
- Notice: Copyright (c) 2025 Vercel Labs; Copyright GitHub, Inc.; Copyright 2025 Paul Bakaus (the upstream NOTICE.md is copied below)
- Changes: merged and shortened, and judged from code. The rules are regrouped into one lens list. The impeccable score tables, `$impeccable` commands, detector CLI, desktop-app and report sections are removed; the awesome-copilot checklist is cut to what code shows, plus a short list of checks that need a screenshot. The P0-P3 to CRITICAL/MAJOR/MINOR mapping is new text. This file is modified from the upstream.

### review/ux.md
- Upstream: https://github.com/pbakaus/impeccable, paths `skill/reference/critique.md` and `skill/reference/harden.md`, commit b49177d32788f2dc585c42831d845dacf1ebed2c
- Licence: Apache-2.0
- Notice: Copyright 2025 Paul Bakaus (the upstream NOTICE.md is copied below)
- Changes: merged and shortened. The Nielsen heuristics become a checklist with no scores, the cognitive-load rule and the persona walkthrough become one walk of the primary action. The sub-agent orchestration, detector, snapshot, question and report steps are removed; the hardening part keeps loading, empty, error, overflow, i18n and boundary-input checks and drops the code samples. The P0-P3 to CRITICAL/MAJOR/MINOR mapping is new text. This file is modified from the upstream.

## Licence texts

### ECC (affaan-m/ECC, LICENSE)

MIT License

Copyright (c) 2026 Affaan Mustafa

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

### caveman (JuliusBrussee/caveman, LICENSE at commit 47c61be, Apache-2.0)

NOTICE: Copyright 2026 Julius Brussee


                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.

### superpowers (obra/superpowers, LICENSE)

MIT License

Copyright (c) 2025 Jesse Vincent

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

### Hermes (NousResearch/hermes-agent, LICENSE)

MIT License

Copyright (c) 2025 Nous Research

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

### supabase (supabase/agent-skills, LICENSE at commit c9be0e9)

MIT License

Copyright (c) 2026 Supabase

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

### dotnet (dotnet/skills, LICENSE at commit cc39642)

The MIT License (MIT)

Copyright (c) .NET Foundation and Contributors

All rights reserved.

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

### vercel-labs/agent-skills (no LICENSE file at commit 5a37a63)

The upstream repo has no LICENSE, NOTICE or COPYING file and no copyright line in any file. Each of `skills/react-best-practices/SKILL.md`, `skills/composition-patterns/SKILL.md` and `skills/react-native-skills/SKILL.md` has the frontmatter line `license: MIT` and nothing more. GitHub's licence API for the repo returns 404. There is no licence text to copy.

### impeccable (pbakaus/impeccable, LICENSE and NOTICE.md at commit b49177d, Apache-2.0)

LICENSE (Apache-2.0, Copyright 2025 Paul Bakaus):

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to the Licensor for inclusion in the Work by the copyright
      owner or by an individual or Legal Entity authorized to submit on
      behalf of the copyright owner. For the purposes of this definition,
      "submitted" means any form of electronic, verbal, or written
      communication sent to the Licensor or its representatives, including
      but not limited to communication on electronic mailing lists, source
      code control systems, and issue tracking systems that are managed by,
      or on behalf of, the Licensor for the purpose of discussing and
      improving the Work, but excluding communication that is conspicuously
      marked or otherwise designated in writing by the copyright owner as
      "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   Copyright 2025 Paul Bakaus

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.

NOTICE.md, verbatim (between the tildes):

~~~text
# Third-Party Notices

This project includes content derived from third-party work, used under the terms of its original license.

## Platform Design Skills

The `skill/reference/ios.md` and `skill/reference/android.md` platform reference files are distilled from ehmo's `platform-design-skills` (Apple Human Interface Guidelines and Material Design 3 rules), rewritten in Impeccable's voice.

**Original work:** https://github.com/ehmo/platform-design-skills
**Original license:** MIT
**Author:** ehmo

## Fonts in the browser extension

The browser extension ships two fonts under `extension/fonts/`, each with its licence text beside it.

**Albert Sans** (`albertsans.ttf`)
**Original work:** https://github.com/usted/Albert-Sans
**Original license:** SIL Open Font License 1.1 (`albertsans-OFL.txt`)
**Copyright:** 2021 The Albert Sans Project Authors

**Alumni Sans** (`alumnisans.ttf`)
**Original work:** https://github.com/googlefonts/alumni
**Original license:** SIL Open Font License 1.1 (`alumnisans-OFL.txt`)
**Copyright:** 2015 The Alumni Sans Project Authors

## Consent rules in the browser extension

The browser extension's journeys answer cookie and consent banners with DuckDuckGo's autoconsent: its engine and rule set, unmodified, ship in `extension/walks/consent-rules.js` behind a small bridge of our own.

**Original work:** https://github.com/duckduckgo/autoconsent (its `dist/autoconsent.playwright.js` and `rules/compact-rules.json`, at the version named on the first line of `consent-rules.js`)
**Original license:** Mozilla Public License 2.0, https://mozilla.org/MPL/2.0/ (the whole of `consent-rules.js`, our bridge included; the rest of this repository is Apache-2.0)
**Copyright:** DuckDuckGo, Inc.
~~~

### expo/skills (expo/skills, LICENSE at commit 88d9bd7)

The MIT License (MIT)

Copyright (c) 2025-present 650 Industries, Inc. (aka Expo)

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

### shadcn-ui/ui (shadcn-ui/ui, LICENSE.md at commit 055aa6b)

MIT License

Copyright (c) 2023 shadcn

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

### mattpocock/skills (mattpocock/skills, LICENSE at commit d653911, MIT)

MIT License

Copyright (c) 2026 Matt Pocock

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

### getsentry/skills (getsentry/skills, LICENSE at commit a582c51, Apache-2.0)

The upstream repo has no NOTICE file at that commit.

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to the Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   Copyright 2025 Functional Software, Inc. dba Sentry

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.

### vercel-labs/web-interface-guidelines (LICENSE at commit 434b7f9, MIT)

MIT License

Copyright (c) 2025 Vercel Labs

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

### github/awesome-copilot (LICENSE at commit 93fc8b9, MIT)

MIT License

Copyright GitHub, Inc.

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

### jakubkrehel/skills (LICENSE at commit 672ae44, MIT)

MIT License

Copyright (c) 2026 Jakub Krehel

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

### ibelick/ui-skills (LICENSE at commit 49289ef, MIT)

MIT License

Copyright (c) 2026 Julien Thibeaut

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

### dammyjay93/interface-design (LICENSE at commit 2f9be32, MIT)

MIT License

Copyright (c) 2026 Damola Akinleye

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
