// Python 3.11 string semantics for the TypeScript port (docs/ts-port-handoff.md §2, §3; stage 0b): code points,
// Python's whitespace and line-boundary sets, repr(), casefold, code-point sorting, and the few stdlib text
// functions the scripts call (shlex.quote, html.escape, difflib, datetime's ISO and strftime/strptime formats).
// Proven against CPython 3.11.11 by tests-ts/pystr.test.ts (goldens from tests-ts/golden-gen/gen_pystr.py) and a
// local live fuzz.
//
// Unicode tables. Where Python asks its own Unicode 14.0 tables (isprintable for repr, isalpha, isdigit, lower,
// upper, casefold), this module asks Bun's ICU through \p{…} and toLowerCase/toUpperCase, masked by
// PY_UNASSIGNED (below): a code point CPython 3.11 calls unassigned is treated as Python treats it, so a character
// Unicode added after 14.0 is escaped by repr and left alone by the case mappings. What remains of the drift is a
// property change to an already-assigned character (docs/ts-port-handoff.md §4 item 5); the goldens check every
// code point and list what is excluded.
//
// Inventory: what scripts/*.py use, and where (surveyed 2026-12-07 on the umbrella branch).
//   !r and repr() in messages: 289 `!r`, 12 repr()   everywhere                         -> pyRepr, pyStr
//   len() / slices / [::-1] on text                  everywhere                           -> cpLen, cpSlice, cpAt
//   .strip() (no argument)          25 scripts (_common converse judge_run run_cases validate_cases ...)  -> strip
//   .lstrip()                       prelook_fix                                                          -> lstrip
//   .rstrip("/"), ("\n"), (os.sep), ()   _jaeger run_cases prelook_fix wait_run                          -> rstrip
//   .split() / .split(None, 1)      build_review_viewer converse judge_run run_cases sim_run wait_run    -> split
//   .split(sep[, 1])                "," "-" "." ":" ";" "\n" "\n\n" os.sep: cluster_failures converse
//                                   make_plan run_cases _sse sim_run sim_replay prelook_fix judge_run    -> split
//   .rsplit(sep, 1)                 "-" "." "/": _common run_cases run_history validate_cases           -> rsplit
//   .splitlines() / (True)          _common _jaeger candidate converse convert_suite normalize_trace
//                                   prelook_fix score_cost seal_record validate_cases wait_run      -> splitlines
//   .lower() / .upper()             build_review_viewer converse run_cases score_agreement rule_report
//                                                                                                -> lower, upper
//   .casefold()                     converse judge_run score_execution seal_record validate_cases   -> casefold
//   .isdigit() / .isalnum() / .isalpha()   _sse judge_run normalize_trace rule_report run_cases sim_replay
//                                                                                     -> isDigit, isAlnum, isAlpha
//   sorted() of str                 everywhere                                                      -> sortedStrs
//   unicodedata.normalize("NFC")    _common converse (and judge_run via _common.nfc)                      -> nfc
//   shlex.quote                     _common run_cases                                               -> shlexQuote
//   html.escape(quote=True)         build_review_viewer                                             -> htmlEscape
//   difflib.SequenceMatcher(a=, b=, autojunk=False).get_opcodes()   build_review_viewer   -> SequenceMatcher
//   difflib.unified_diff(old, new, "a/x", "b/x")   candidate                                       -> unifiedDiff
//   difflib.get_close_matches(key, keys, n=1)      make_plan                                  -> getCloseMatches
//   datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ" | "%Y%m%dT%H%M%SZ" | "%Y-%m-%d")
//                                   candidate judge_run make_plan pin_baseline prelook_fix run_cases
//                                   score_agreement sim_replay wait_run                    -> utcNow, strftime
//   datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ")   judge_run run_cases                            -> strptime
//   datetime.fromisoformat(text)    run_cases (--not-before)                                    -> fromisoformat
//   date.fromisoformat / .isoformat()   score_cost (price table as_of)     -> dateFromisoformat, isoformat
//   date/datetime .isoformat()      convert_suite (jsonable, YAML dates)                              -> isoformat
//   timedelta arithmetic, .replace(microsecond=0), .total_seconds()   run_cases wait_run
//                                                      -> addMicros, addSeconds, replaceMicrosecond, totalSeconds
//   textwrap: not used.

import { PyDict, compareCodePoints, items } from "./_pyjson.ts";
import {
  PyFloat,
  PyTypeError,
  PyValueError,
  floatRepr,
  intStr,
  trueDiv,
  unicodeDigitValue,
} from "./_pynum.ts";

export { compareCodePoints };

export class PyIndexError extends Error {
  override name = "IndexError";
}

// ---------------------------------------------------------------------------------------------------------------
// Generated tables.

// BEGIN GENERATED by gen_pystr_tables.py
// CPython 3.11.11, Unicode 14.0.0. Regenerate; do not edit.
const PY_UNASSIGNED =
  "378-379,380-383,38b,38d,3a2,530,557-558,58b-58c,590,5c8-5cf,5eb-5ee,5f5-5ff,70e,74b-74c,7b2-7bf," +
  "7fb-7fc,82e-82f,83f,85c-85d,85f,86b-86f,88f,892-897,984,98d-98e,991-992,9a9,9b1,9b3-9b5,9ba-9bb," +
  "9c5-9c6,9c9-9ca,9cf-9d6,9d8-9db,9de,9e4-9e5,9ff-a00,a04,a0b-a0e,a11-a12,a29,a31,a34,a37,a3a-a3b,a3d," +
  "a43-a46,a49-a4a,a4e-a50,a52-a58,a5d,a5f-a65,a77-a80,a84,a8e,a92,aa9,ab1,ab4,aba-abb,ac6,aca,ace-acf," +
  "ad1-adf,ae4-ae5,af2-af8,b00,b04,b0d-b0e,b11-b12,b29,b31,b34,b3a-b3b,b45-b46,b49-b4a,b4e-b54,b58-b5b," +
  "b5e,b64-b65,b78-b81,b84,b8b-b8d,b91,b96-b98,b9b,b9d,ba0-ba2,ba5-ba7,bab-bad,bba-bbd,bc3-bc5,bc9," +
  "bce-bcf,bd1-bd6,bd8-be5,bfb-bff,c0d,c11,c29,c3a-c3b,c45,c49,c4e-c54,c57,c5b-c5c,c5e-c5f,c64-c65," +
  "c70-c76,c8d,c91,ca9,cb4,cba-cbb,cc5,cc9,cce-cd4,cd7-cdc,cdf,ce4-ce5,cf0,cf3-cff,d0d,d11,d45,d49," +
  "d50-d53,d64-d65,d80,d84,d97-d99,db2,dbc,dbe-dbf,dc7-dc9,dcb-dce,dd5,dd7,de0-de5,df0-df1,df5-e00," +
  "e3b-e3e,e5c-e80,e83,e85,e8b,ea4,ea6,ebe-ebf,ec5,ec7,ece-ecf,eda-edb,ee0-eff,f48,f6d-f70,f98,fbd,fcd," +
  "fdb-fff,10c6,10c8-10cc,10ce-10cf,1249,124e-124f,1257,1259,125e-125f,1289,128e-128f,12b1,12b6-12b7," +
  "12bf,12c1,12c6-12c7,12d7,1311,1316-1317,135b-135c,137d-137f,139a-139f,13f6-13f7,13fe-13ff,169d-169f," +
  "16f9-16ff,1716-171e,1737-173f,1754-175f,176d,1771,1774-177f,17de-17df,17ea-17ef,17fa-17ff,181a-181f," +
  "1879-187f,18ab-18af,18f6-18ff,191f,192c-192f,193c-193f,1941-1943,196e-196f,1975-197f,19ac-19af," +
  "19ca-19cf,19db-19dd,1a1c-1a1d,1a5f,1a7d-1a7e,1a8a-1a8f,1a9a-1a9f,1aae-1aaf,1acf-1aff,1b4d-1b4f,1b7f," +
  "1bf4-1bfb,1c38-1c3a,1c4a-1c4c,1c89-1c8f,1cbb-1cbc,1cc8-1ccf,1cfb-1cff,1f16-1f17,1f1e-1f1f,1f46-1f47," +
  "1f4e-1f4f,1f58,1f5a,1f5c,1f5e,1f7e-1f7f,1fb5,1fc5,1fd4-1fd5,1fdc,1ff0-1ff1,1ff5,1fff,2065,2072-2073," +
  "208f,209d-209f,20c1-20cf,20f1-20ff,218c-218f,2427-243f,244b-245f,2b74-2b75,2b96,2cf4-2cf8,2d26," +
  "2d28-2d2c,2d2e-2d2f,2d68-2d6e,2d71-2d7e,2d97-2d9f,2da7,2daf,2db7,2dbf,2dc7,2dcf,2dd7,2ddf,2e5e-2e7f," +
  "2e9a,2ef4-2eff,2fd6-2fef,2ffc-2fff,3040,3097-3098,3100-3104,3130,318f,31e4-31ef,321f,a48d-a48f," +
  "a4c7-a4cf,a62c-a63f,a6f8-a6ff,a7cb-a7cf,a7d2,a7d4,a7da-a7f1,a82d-a82f,a83a-a83f,a878-a87f,a8c6-a8cd," +
  "a8da-a8df,a954-a95e,a97d-a97f,a9ce,a9da-a9dd,a9ff,aa37-aa3f,aa4e-aa4f,aa5a-aa5b,aac3-aada,aaf7-ab00," +
  "ab07-ab08,ab0f-ab10,ab17-ab1f,ab27,ab2f,ab6c-ab6f,abee-abef,abfa-abff,d7a4-d7af,d7c7-d7ca,d7fc-d7ff," +
  "fa6e-fa6f,fada-faff,fb07-fb12,fb18-fb1c,fb37,fb3d,fb3f,fb42,fb45,fbc3-fbd2,fd90-fd91,fdc8-fdce," +
  "fdd0-fdef,fe1a-fe1f,fe53,fe67,fe6c-fe6f,fe75,fefd-fefe,ff00,ffbf-ffc1,ffc8-ffc9,ffd0-ffd1,ffd8-ffd9," +
  "ffdd-ffdf,ffe7,ffef-fff8,fffe-ffff,1000c,10027,1003b,1003e,1004e-1004f,1005e-1007f,100fb-100ff," +
  "10103-10106,10134-10136,1018f,1019d-1019f,101a1-101cf,101fe-1027f,1029d-1029f,102d1-102df," +
  "102fc-102ff,10324-1032c,1034b-1034f,1037b-1037f,1039e,103c4-103c7,103d6-103ff,1049e-1049f," +
  "104aa-104af,104d4-104d7,104fc-104ff,10528-1052f,10564-1056e,1057b,1058b,10593,10596,105a2,105b2," +
  "105ba,105bd-105ff,10737-1073f,10756-1075f,10768-1077f,10786,107b1,107bb-107ff,10806-10807,10809," +
  "10836,10839-1083b,1083d-1083e,10856,1089f-108a6,108b0-108df,108f3,108f6-108fa,1091c-1091e," +
  "1093a-1093e,10940-1097f,109b8-109bb,109d0-109d1,10a04,10a07-10a0b,10a14,10a18,10a36-10a37," +
  "10a3b-10a3e,10a49-10a4f,10a59-10a5f,10aa0-10abf,10ae7-10aea,10af7-10aff,10b36-10b38,10b56-10b57," +
  "10b73-10b77,10b92-10b98,10b9d-10ba8,10bb0-10bff,10c49-10c7f,10cb3-10cbf,10cf3-10cf9,10d28-10d2f," +
  "10d3a-10e5f,10e7f,10eaa,10eae-10eaf,10eb2-10eff,10f28-10f2f,10f5a-10f6f,10f8a-10faf,10fcc-10fdf," +
  "10ff7-10fff,1104e-11051,11076-1107e,110c3-110cc,110ce-110cf,110e9-110ef,110fa-110ff,11135," +
  "11148-1114f,11177-1117f,111e0,111f5-111ff,11212,1123f-1127f,11287,11289,1128e,1129e,112aa-112af," +
  "112eb-112ef,112fa-112ff,11304,1130d-1130e,11311-11312,11329,11331,11334,1133a,11345-11346," +
  "11349-1134a,1134e-1134f,11351-11356,11358-1135c,11364-11365,1136d-1136f,11375-113ff,1145c," +
  "11462-1147f,114c8-114cf,114da-1157f,115b6-115b7,115de-115ff,11645-1164f,1165a-1165f,1166d-1167f," +
  "116ba-116bf,116ca-116ff,1171b-1171c,1172c-1172f,11747-117ff,1183c-1189f,118f3-118fe,11907-11908," +
  "1190a-1190b,11914,11917,11936,11939-1193a,11947-1194f,1195a-1199f,119a8-119a9,119d8-119d9," +
  "119e5-119ff,11a48-11a4f,11aa3-11aaf,11af9-11bff,11c09,11c37,11c46-11c4f,11c6d-11c6f,11c90-11c91," +
  "11ca8,11cb7-11cff,11d07,11d0a,11d37-11d39,11d3b,11d3e,11d48-11d4f,11d5a-11d5f,11d66,11d69,11d8f," +
  "11d92,11d99-11d9f,11daa-11edf,11ef9-11faf,11fb1-11fbf,11ff2-11ffe,1239a-123ff,1246f,12475-1247f," +
  "12544-12f8f,12ff3-12fff,1342f,13439-143ff,14647-167ff,16a39-16a3f,16a5f,16a6a-16a6d,16abf," +
  "16aca-16acf,16aee-16aef,16af6-16aff,16b46-16b4f,16b5a,16b62,16b78-16b7c,16b90-16e3f,16e9b-16eff," +
  "16f4b-16f4e,16f88-16f8e,16fa0-16fdf,16fe5-16fef,16ff2-16fff,187f8-187ff,18cd6-18cff,18d09-1afef," +
  "1aff4,1affc,1afff,1b123-1b14f,1b153-1b163,1b168-1b16f,1b2fc-1bbff,1bc6b-1bc6f,1bc7d-1bc7f," +
  "1bc89-1bc8f,1bc9a-1bc9b,1bca4-1ceff,1cf2e-1cf2f,1cf47-1cf4f,1cfc4-1cfff,1d0f6-1d0ff,1d127-1d128," +
  "1d1eb-1d1ff,1d246-1d2df,1d2f4-1d2ff,1d357-1d35f,1d379-1d3ff,1d455,1d49d,1d4a0-1d4a1,1d4a3-1d4a4," +
  "1d4a7-1d4a8,1d4ad,1d4ba,1d4bc,1d4c4,1d506,1d50b-1d50c,1d515,1d51d,1d53a,1d53f,1d545,1d547-1d549," +
  "1d551,1d6a6-1d6a7,1d7cc-1d7cd,1da8c-1da9a,1daa0,1dab0-1deff,1df1f-1dfff,1e007,1e019-1e01a,1e022," +
  "1e025,1e02b-1e0ff,1e12d-1e12f,1e13e-1e13f,1e14a-1e14d,1e150-1e28f,1e2af-1e2bf,1e2fa-1e2fe," +
  "1e300-1e7df,1e7e7,1e7ec,1e7ef,1e7ff,1e8c5-1e8c6,1e8d7-1e8ff,1e94c-1e94f,1e95a-1e95d,1e960-1ec70," +
  "1ecb5-1ed00,1ed3e-1edff,1ee04,1ee20,1ee23,1ee25-1ee26,1ee28,1ee33,1ee38,1ee3a,1ee3c-1ee41," +
  "1ee43-1ee46,1ee48,1ee4a,1ee4c,1ee50,1ee53,1ee55-1ee56,1ee58,1ee5a,1ee5c,1ee5e,1ee60,1ee63," +
  "1ee65-1ee66,1ee6b,1ee73,1ee78,1ee7d,1ee7f,1ee8a,1ee9c-1eea0,1eea4,1eeaa,1eebc-1eeef,1eef2-1efff," +
  "1f02c-1f02f,1f094-1f09f,1f0af-1f0b0,1f0c0,1f0d0,1f0f6-1f0ff,1f1ae-1f1e5,1f203-1f20f,1f23c-1f23f," +
  "1f249-1f24f,1f252-1f25f,1f266-1f2ff,1f6d8-1f6dc,1f6ed-1f6ef,1f6fd-1f6ff,1f774-1f77f,1f7d9-1f7df," +
  "1f7ec-1f7ef,1f7f1-1f7ff,1f80c-1f80f,1f848-1f84f,1f85a-1f85f,1f888-1f88f,1f8ae-1f8af,1f8b2-1f8ff," +
  "1fa54-1fa5f,1fa6e-1fa6f,1fa75-1fa77,1fa7d-1fa7f,1fa87-1fa8f,1faad-1faaf,1fabb-1fabf,1fac6-1facf," +
  "1fada-1fadf,1fae8-1faef,1faf7-1faff,1fb93,1fbcb-1fbef,1fbfa-1ffff,2a6e0-2a6ff,2b739-2b73f," +
  "2b81e-2b81f,2cea2-2ceaf,2ebe1-2f7ff,2fa1e-2ffff,3134b-e0000,e0002-e001f,e0080-e00ff,e01f0-effff," +
  "ffffe-fffff,10fffe-10ffff";
const CASEFOLD =
  "b5:3bc,df:73.73,149:2bc.6e,17f:73,1f0:6a.30c,345:3b9,390:3b9.308.301,3b0:3c5.308.301,3c2:3c3,3d0:3b2," +
  "3d1:3b8,3d5:3c6,3d6:3c0,3f0:3ba,3f1:3c1,3f5:3b5,587:565.582,13a0:13a0,13a1:13a1,13a2:13a2,13a3:13a3," +
  "13a4:13a4,13a5:13a5,13a6:13a6,13a7:13a7,13a8:13a8,13a9:13a9,13aa:13aa,13ab:13ab,13ac:13ac,13ad:13ad," +
  "13ae:13ae,13af:13af,13b0:13b0,13b1:13b1,13b2:13b2,13b3:13b3,13b4:13b4,13b5:13b5,13b6:13b6,13b7:13b7," +
  "13b8:13b8,13b9:13b9,13ba:13ba,13bb:13bb,13bc:13bc,13bd:13bd,13be:13be,13bf:13bf,13c0:13c0,13c1:13c1," +
  "13c2:13c2,13c3:13c3,13c4:13c4,13c5:13c5,13c6:13c6,13c7:13c7,13c8:13c8,13c9:13c9,13ca:13ca,13cb:13cb," +
  "13cc:13cc,13cd:13cd,13ce:13ce,13cf:13cf,13d0:13d0,13d1:13d1,13d2:13d2,13d3:13d3,13d4:13d4,13d5:13d5," +
  "13d6:13d6,13d7:13d7,13d8:13d8,13d9:13d9,13da:13da,13db:13db,13dc:13dc,13dd:13dd,13de:13de,13df:13df," +
  "13e0:13e0,13e1:13e1,13e2:13e2,13e3:13e3,13e4:13e4,13e5:13e5,13e6:13e6,13e7:13e7,13e8:13e8,13e9:13e9," +
  "13ea:13ea,13eb:13eb,13ec:13ec,13ed:13ed,13ee:13ee,13ef:13ef,13f0:13f0,13f1:13f1,13f2:13f2,13f3:13f3," +
  "13f4:13f4,13f5:13f5,13f8:13f0,13f9:13f1,13fa:13f2,13fb:13f3,13fc:13f4,13fd:13f5,1c80:432,1c81:434," +
  "1c82:43e,1c83:441,1c84:442,1c85:442,1c86:44a,1c87:463,1c88:a64b,1e96:68.331,1e97:74.308,1e98:77.30a," +
  "1e99:79.30a,1e9a:61.2be,1e9b:1e61,1e9e:73.73,1f50:3c5.313,1f52:3c5.313.300,1f54:3c5.313.301," +
  "1f56:3c5.313.342,1f80:1f00.3b9,1f81:1f01.3b9,1f82:1f02.3b9,1f83:1f03.3b9,1f84:1f04.3b9,1f85:1f05.3b9," +
  "1f86:1f06.3b9,1f87:1f07.3b9,1f88:1f00.3b9,1f89:1f01.3b9,1f8a:1f02.3b9,1f8b:1f03.3b9,1f8c:1f04.3b9," +
  "1f8d:1f05.3b9,1f8e:1f06.3b9,1f8f:1f07.3b9,1f90:1f20.3b9,1f91:1f21.3b9,1f92:1f22.3b9,1f93:1f23.3b9," +
  "1f94:1f24.3b9,1f95:1f25.3b9,1f96:1f26.3b9,1f97:1f27.3b9,1f98:1f20.3b9,1f99:1f21.3b9,1f9a:1f22.3b9," +
  "1f9b:1f23.3b9,1f9c:1f24.3b9,1f9d:1f25.3b9,1f9e:1f26.3b9,1f9f:1f27.3b9,1fa0:1f60.3b9,1fa1:1f61.3b9," +
  "1fa2:1f62.3b9,1fa3:1f63.3b9,1fa4:1f64.3b9,1fa5:1f65.3b9,1fa6:1f66.3b9,1fa7:1f67.3b9,1fa8:1f60.3b9," +
  "1fa9:1f61.3b9,1faa:1f62.3b9,1fab:1f63.3b9,1fac:1f64.3b9,1fad:1f65.3b9,1fae:1f66.3b9,1faf:1f67.3b9," +
  "1fb2:1f70.3b9,1fb3:3b1.3b9,1fb4:3ac.3b9,1fb6:3b1.342,1fb7:3b1.342.3b9,1fbc:3b1.3b9,1fbe:3b9," +
  "1fc2:1f74.3b9,1fc3:3b7.3b9,1fc4:3ae.3b9,1fc6:3b7.342,1fc7:3b7.342.3b9,1fcc:3b7.3b9,1fd2:3b9.308.300," +
  "1fd3:3b9.308.301,1fd6:3b9.342,1fd7:3b9.308.342,1fe2:3c5.308.300,1fe3:3c5.308.301,1fe4:3c1.313," +
  "1fe6:3c5.342,1fe7:3c5.308.342,1ff2:1f7c.3b9,1ff3:3c9.3b9,1ff4:3ce.3b9,1ff6:3c9.342,1ff7:3c9.342.3b9," +
  "1ffc:3c9.3b9,ab70:13a0,ab71:13a1,ab72:13a2,ab73:13a3,ab74:13a4,ab75:13a5,ab76:13a6,ab77:13a7," +
  "ab78:13a8,ab79:13a9,ab7a:13aa,ab7b:13ab,ab7c:13ac,ab7d:13ad,ab7e:13ae,ab7f:13af,ab80:13b0,ab81:13b1," +
  "ab82:13b2,ab83:13b3,ab84:13b4,ab85:13b5,ab86:13b6,ab87:13b7,ab88:13b8,ab89:13b9,ab8a:13ba,ab8b:13bb," +
  "ab8c:13bc,ab8d:13bd,ab8e:13be,ab8f:13bf,ab90:13c0,ab91:13c1,ab92:13c2,ab93:13c3,ab94:13c4,ab95:13c5," +
  "ab96:13c6,ab97:13c7,ab98:13c8,ab99:13c9,ab9a:13ca,ab9b:13cb,ab9c:13cc,ab9d:13cd,ab9e:13ce,ab9f:13cf," +
  "aba0:13d0,aba1:13d1,aba2:13d2,aba3:13d3,aba4:13d4,aba5:13d5,aba6:13d6,aba7:13d7,aba8:13d8,aba9:13d9," +
  "abaa:13da,abab:13db,abac:13dc,abad:13dd,abae:13de,abaf:13df,abb0:13e0,abb1:13e1,abb2:13e2,abb3:13e3," +
  "abb4:13e4,abb5:13e5,abb6:13e6,abb7:13e7,abb8:13e8,abb9:13e9,abba:13ea,abbb:13eb,abbc:13ec,abbd:13ed," +
  "abbe:13ee,abbf:13ef,fb00:66.66,fb01:66.69,fb02:66.6c,fb03:66.66.69,fb04:66.66.6c,fb05:73.74," +
  "fb06:73.74,fb13:574.576,fb14:574.565,fb15:574.56b,fb16:57e.576,fb17:574.56d";
const DIGITS =
  "b2-b3,b9,1369-1371,19da,2070,2074-2079,2080-2089,2460-2468,2474-247c,2488-2490,24ea,24f5-24fd,24ff," +
  "2776-277e,2780-2788,278a-2792,10a40-10a43,10e60-10e68,11052-1105a,1f100-1f10a";
// END GENERATED

function parseRanges(text: string): Uint32Array {
  const out: number[] = [];
  for (const piece of text.split(",")) {
    const dash = piece.indexOf("-");
    const a = parseInt(dash < 0 ? piece : piece.slice(0, dash), 16);
    const b = dash < 0 ? a : parseInt(piece.slice(dash + 1), 16);
    out.push(a, b);
  }
  return Uint32Array.from(out);
}

function inRanges(table: Uint32Array, cp: number): boolean {
  let lo = 0;
  let hi = table.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const a = table[2 * mid] ?? 0;
    const b = table[2 * mid + 1] ?? 0;
    if (cp < a) hi = mid - 1;
    else if (cp > b) lo = mid + 1;
    else return true;
  }
  return false;
}

const UNASSIGNED = parseRanges(PY_UNASSIGNED);
const DIGIT_RANGES = parseRanges(DIGITS);
const FOLDS = new Map<number, string>();
for (const entry of CASEFOLD.split(",")) {
  const [cp, to] = entry.split(":");
  FOLDS.set(parseInt(cp ?? "0", 16), String.fromCodePoint(...(to ?? "").split(".").map((h) => parseInt(h, 16))));
}

/** CPython 3.11 calls this code point unassigned (category Cn). */
export function pyUnassigned(cp: number): boolean {
  return inRanges(UNASSIGNED, cp);
}

// ---------------------------------------------------------------------------------------------------------------
// Code points.

/** list(s): the code points, a lone surrogate being one. */
export function cpArray(s: string): string[] {
  return Array.from(s);
}

/** len(s). */
export function cpLen(s: string): number {
  let n = s.length;
  for (let i = 0; i + 1 < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

function hasSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) return true;
  }
  return false;
}

/** s[i], negative i counting from the end. */
export function cpAt(s: string, i: number): string {
  const cps = hasSurrogate(s) ? cpArray(s) : null;
  const n = cps === null ? s.length : cps.length;
  const k = i < 0 ? i + n : i;
  if (k < 0 || k >= n) throw new PyIndexError("string index out of range");
  return cps === null ? (s[k] ?? "") : (cps[k] ?? "");
}

/** s[start:stop:step], with Python's clamping and negative indices. `null` is an omitted bound. */
export function cpSlice(s: string, start: number | null = null, stop: number | null = null, step = 1): string {
  if (step === 0) throw new PyValueError("slice step cannot be zero");
  const fast = !hasSurrogate(s);
  const cps = fast ? null : cpArray(s);
  const length = fast ? s.length : (cps?.length ?? 0);
  const adjust = (v: number | null, dflt: number): number => {
    if (v === null) return dflt;
    if (v < 0) {
      v += length;
      if (v < 0) v = step < 0 ? -1 : 0;
    } else if (v >= length) v = step < 0 ? length - 1 : length;
    return v;
  };
  const a = adjust(start, step < 0 ? length - 1 : 0);
  const b = adjust(stop, step < 0 ? -1 : length);
  if (step === 1) {
    if (b <= a) return "";
    return fast ? s.slice(a, b) : (cps ?? []).slice(a, b).join("");
  }
  const at = (i: number): string => (fast ? (s[i] ?? "") : (cps?.[i] ?? ""));
  let out = "";
  if (step > 0) for (let i = a; i < b; i += step) out += at(i);
  else for (let i = a; i > b; i += step) out += at(i);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Whitespace and lines: str.isspace() and str.splitlines() in CPython 3.11 (fixed sets, all in the BMP).

function isSpaceCode(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x1f);
  if (c < 0x85) return false;
  return (
    c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000
  );
}

function isLineBreak(c: number): boolean {
  return (c >= 0x0a && c <= 0x0d) || (c >= 0x1c && c <= 0x1e) || c === 0x85 || c === 0x2028 || c === 0x2029;
}

/** A single character's str.isspace(). */
export function isSpace(ch: string): boolean {
  return ch.length === 1 && isSpaceCode(ch.charCodeAt(0));
}

function stripWith(s: string, chars: string | null | undefined, left: boolean, right: boolean): string {
  if (chars === null || chars === undefined) {
    let i = 0;
    let j = s.length;
    if (left) while (i < j && isSpaceCode(s.charCodeAt(i))) i++;
    if (right) while (j > i && isSpaceCode(s.charCodeAt(j - 1))) j--;
    return s.slice(i, j);
  }
  const set = new Set(cpArray(chars));
  const cps = cpArray(s);
  let i = 0;
  let j = cps.length;
  if (left) while (i < j && set.has(cps[i] ?? "")) i++;
  if (right) while (j > i && set.has(cps[j - 1] ?? "")) j--;
  return cps.slice(i, j).join("");
}

/** str.strip([chars]). */
export function strip(s: string, chars?: string | null): string {
  return stripWith(s, chars, true, true);
}

/** str.lstrip([chars]). */
export function lstrip(s: string, chars?: string | null): string {
  return stripWith(s, chars, true, false);
}

/** str.rstrip([chars]). */
export function rstrip(s: string, chars?: string | null): string {
  return stripWith(s, chars, false, true);
}

/** str.split(sep=None, maxsplit=-1). */
export function split(s: string, sep: string | null = null, maxsplit = -1): string[] {
  let maxcount = maxsplit < 0 ? Number.MAX_SAFE_INTEGER : maxsplit;
  const out: string[] = [];
  if (sep === null) {
    const n = s.length;
    let i = 0;
    while (maxcount-- > 0) {
      while (i < n && isSpaceCode(s.charCodeAt(i))) i++;
      if (i === n) break;
      const j = i;
      i++;
      while (i < n && !isSpaceCode(s.charCodeAt(i))) i++;
      out.push(s.slice(j, i));
    }
    if (i < n) {
      while (i < n && isSpaceCode(s.charCodeAt(i))) i++;
      if (i !== n) out.push(s.slice(i));
    }
    return out;
  }
  if (sep === "") throw new PyValueError("empty separator");
  let i = 0;
  while (maxcount-- > 0) {
    const k = s.indexOf(sep, i);
    if (k < 0) break;
    out.push(s.slice(i, k));
    i = k + sep.length;
  }
  out.push(s.slice(i));
  return out;
}

/** str.rsplit(sep=None, maxsplit=-1). */
export function rsplit(s: string, sep: string | null = null, maxsplit = -1): string[] {
  let maxcount = maxsplit < 0 ? Number.MAX_SAFE_INTEGER : maxsplit;
  const out: string[] = [];
  if (sep === null) {
    let i = s.length - 1;
    while (maxcount-- > 0) {
      while (i >= 0 && isSpaceCode(s.charCodeAt(i))) i--;
      if (i < 0) break;
      const j = i;
      i--;
      while (i >= 0 && !isSpaceCode(s.charCodeAt(i))) i--;
      out.push(s.slice(i + 1, j + 1));
    }
    if (i >= 0) {
      while (i >= 0 && isSpaceCode(s.charCodeAt(i))) i--;
      if (i >= 0) out.push(s.slice(0, i + 1));
    }
    return out.reverse();
  }
  if (sep === "") throw new PyValueError("empty separator");
  let j = s.length;
  while (maxcount-- > 0) {
    if (j - sep.length < 0) break;
    const k = s.lastIndexOf(sep, j - sep.length);
    if (k < 0) break;
    out.push(s.slice(k + sep.length, j));
    j = k;
  }
  out.push(s.slice(0, j));
  return out.reverse();
}

/** str.splitlines(keepends=False). */
export function splitlines(s: string, keepends = false): string[] {
  const out: string[] = [];
  const n = s.length;
  let i = 0;
  while (i < n) {
    const j = i;
    while (i < n && !isLineBreak(s.charCodeAt(i))) i++;
    let eol = i;
    if (i < n) {
      if (s.charCodeAt(i) === 0x0d && i + 1 < n && s.charCodeAt(i + 1) === 0x0a) i += 2;
      else i++;
      if (keepends) eol = i;
    }
    out.push(s.slice(j, eol));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Case and character classes.

function hasUnassigned(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0378 && pyUnassigned(cp)) return true;
  }
  return false;
}

/** A character whose case CPython 3.11 leaves alone though ICU maps it: one Python does not know, or one whose
 * ICU mapping is to a character Python does not know (a case pair Unicode completed later: ƛ -> U+A7DC). */
function frozen(ch: string, f: (part: string) => string): boolean {
  return hasUnassigned(ch) || hasUnassigned(f(ch));
}

function mapCase(s: string, f: (part: string) => string): string {
  let ascii = true;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) return f(s);
  // A frozen character keeps its case; the parts between are mapped as wholes (final sigma looks at context).
  let out = "";
  let part = "";
  for (const ch of s) {
    if ((ch.codePointAt(0) ?? 0) >= 0x80 && frozen(ch, f)) {
      out += f(part) + ch;
      part = "";
    } else part += ch;
  }
  return out + f(part);
}

/** str.lower(). */
export function lower(s: string): string {
  return mapCase(s, (x) => x.toLowerCase());
}

/** str.upper(). */
export function upper(s: string): string {
  return mapCase(s, (x) => x.toUpperCase());
}

/** str.casefold(): full case folding, per character (no final-sigma context, unlike lower()). */
export function casefold(s: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const fold = FOLDS.get(cp);
    if (fold !== undefined) out += fold;
    else if (cp < 0x80) out += cp >= 0x41 && cp <= 0x5a ? String.fromCharCode(cp + 32) : ch;
    else out += frozen(ch, (x) => x.toLowerCase()) ? ch : ch.toLowerCase();
  }
  return out;
}

const LETTER = /^\p{L}/u;
const NUMBER = /^\p{N}/u;
const NOT_PRINTABLE = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function everyCp(s: string, pred: (ch: string, cp: number) => boolean): boolean {
  if (s === "") return false;
  for (const ch of s) if (!pred(ch, ch.codePointAt(0) ?? 0)) return false;
  return true;
}

/** str.isalpha(). */
export function isAlpha(s: string): boolean {
  return everyCp(s, (ch, cp) => (cp < 0x80 ? (cp | 0x20) >= 0x61 && (cp | 0x20) <= 0x7a : LETTER.test(ch) && !pyUnassigned(cp)));
}

/** str.isdecimal(). */
export function isDecimal(s: string): boolean {
  return everyCp(s, (ch, cp) => (cp < 0x80 ? cp >= 0x30 && cp <= 0x39 : unicodeDigitValue(ch) !== undefined && !pyUnassigned(cp)));
}

/** str.isdigit(): decimal digits and the other digits (superscripts, circled digits, ...). */
export function isDigit(s: string): boolean {
  return everyCp(
    s,
    (ch, cp) => (cp < 0x80 ? cp >= 0x30 && cp <= 0x39 : (unicodeDigitValue(ch) !== undefined && !pyUnassigned(cp)) || inRanges(DIGIT_RANGES, cp)),
  );
}

/** str.isalnum(): every character alpha, decimal, digit or numeric, which is Unicode L or N. */
export function isAlnum(s: string): boolean {
  return everyCp(s, (ch, cp) => {
    if (cp < 0x80) return (cp >= 0x30 && cp <= 0x39) || ((cp | 0x20) >= 0x61 && (cp | 0x20) <= 0x7a);
    return (LETTER.test(ch) || NUMBER.test(ch)) && !pyUnassigned(cp);
  });
}

/** str.isspace(). */
export function isSpaceStr(s: string): boolean {
  if (s === "") return false;
  for (let i = 0; i < s.length; i++) if (!isSpaceCode(s.charCodeAt(i))) return false;
  return true;
}

function printableCp(ch: string, cp: number): boolean {
  if (cp < 0x7f) return cp >= 0x20;
  if (cp < 0xa1) return false;
  return !NOT_PRINTABLE.test(ch) && !pyUnassigned(cp);
}

/** str.isprintable() (true for ""). */
export function isPrintable(s: string): boolean {
  for (const ch of s) if (!printableCp(ch, ch.codePointAt(0) ?? 0)) return false;
  return true;
}

/** unicodedata.normalize("NFC", s). */
export function nfc(s: string): string {
  return s.normalize("NFC");
}

/** sorted(strs): code-point order, stable. */
export function sortedStrs(xs: Iterable<string>): string[] {
  return [...xs].sort(compareCodePoints);
}

// ---------------------------------------------------------------------------------------------------------------
// repr() and str().

/** A Python tuple, for repr only: `(1,)`, `(1, 2)`. */
export class PyTuple {
  readonly items: readonly unknown[];
  constructor(items: readonly unknown[]) {
    this.items = items;
  }
}

export function tuple(...items: unknown[]): PyTuple {
  return new PyTuple(items);
}

function hex(n: number, width: number): string {
  return n.toString(16).padStart(width, "0");
}

/** repr(str): CPython's unicode_repr. */
export function strRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === quote || ch === "\\") out += "\\" + ch;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (cp < 0x20 || cp === 0x7f) out += "\\x" + hex(cp, 2);
    else if (cp < 0x7f) out += ch;
    else if (printableCp(ch, cp)) out += ch;
    else if (cp <= 0xff) out += "\\x" + hex(cp, 2);
    else if (cp <= 0xffff) out += "\\u" + hex(cp, 4);
    else out += "\\U" + hex(cp, 8);
  }
  return out + quote;
}

function isPlainObject(o: unknown): o is Record<string, unknown> {
  if (typeof o !== "object" || o === null) return false;
  const proto: unknown = Object.getPrototypeOf(o);
  return proto === Object.prototype || proto === null;
}

/** repr(x) for the values the scripts put in messages: str, int, float, bool, None, list, tuple, dict. */
export function pyRepr(x: unknown): string {
  if (typeof x === "string") return strRepr(x);
  if (x === null) return "None";
  if (x === true) return "True";
  if (x === false) return "False";
  if (typeof x === "bigint") return x.toString();
  if (typeof x === "number") return Number.isInteger(x) ? intStr(x) : floatRepr(x);
  if (x instanceof PyFloat) return floatRepr(x.value);
  if (Array.isArray(x)) return "[" + x.map(pyRepr).join(", ") + "]";
  if (x instanceof PyTuple) {
    return "(" + x.items.map(pyRepr).join(", ") + (x.items.length === 1 ? "," : "") + ")";
  }
  if (x instanceof Map) {
    const parts: string[] = [];
    for (const [k, v] of x as Map<unknown, unknown>) parts.push(pyRepr(k) + ": " + pyRepr(v));
    return "{" + parts.join(", ") + "}";
  }
  if (isPlainObject(x)) {
    // _pyjson's items() refuses an object JavaScript has reordered (an integer-like key).
    return "{" + items(x).map(([k, v]) => strRepr(k) + ": " + pyRepr(v)).join(", ") + "}";
  }
  throw new PyTypeError(`pyRepr: no Python repr for a ${typeof x}`);
}

/** str(x): a str as it is, anything else as repr (which is str for every type above). */
export function pyStr(x: unknown): string {
  return typeof x === "string" ? x : pyRepr(x);
}

// ---------------------------------------------------------------------------------------------------------------
// shlex.quote, html.escape.

function shellSafe(c: number): boolean {
  // [\w@%+=:,./-] with re.ASCII
  return (
    (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c === 0x40 ||
    c === 0x25 || c === 0x2b || c === 0x3d || c === 0x3a || c === 0x2c || c === 0x2e || c === 0x2f || c === 0x2d
  );
}

/** shlex.quote(s). */
export function shlexQuote(s: string): string {
  if (s === "") return "''";
  let safe = true;
  for (let i = 0; i < s.length; i++) {
    if (!shellSafe(s.charCodeAt(i))) {
      safe = false;
      break;
    }
  }
  if (safe) return s;
  return "'" + s.split("'").join("'\"'\"'") + "'";
}

/** html.escape(s, quote). */
export function htmlEscape(s: string, quote = true): string {
  let out = s.split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
  if (quote) out = out.split('"').join("&quot;").split("'").join("&#x27;");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// datetime: the proleptic Gregorian calendar, a naive or fixed-offset datetime, and the formats the scripts use.

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_BEFORE_MONTH = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];

function isLeap(y: number): boolean {
  return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
}

function daysInMonth(y: number, m: number): number {
  return m === 2 && isLeap(y) ? 29 : (DAYS_IN_MONTH[m] ?? 0);
}

function daysBeforeYear(y: number): number {
  const z = y - 1;
  return z * 365 + Math.floor(z / 4) - Math.floor(z / 100) + Math.floor(z / 400);
}

/** datetime's toordinal(): 0001-01-01 is day 1. */
function ymdToOrd(y: number, m: number, d: number): number {
  return daysBeforeYear(y) + (DAYS_BEFORE_MONTH[m] ?? 0) + (m > 2 && isLeap(y) ? 1 : 0) + d;
}

/** fromordinal(), CPython's ord_to_ymd. */
function ordToYmd(n: number): [number, number, number] {
  n -= 1;
  const n400 = Math.floor(n / 146097);
  n -= n400 * 146097;
  const n100 = Math.floor(n / 36524);
  n -= n100 * 36524;
  const n4 = Math.floor(n / 1461);
  n -= n4 * 1461;
  const n1 = Math.floor(n / 365);
  n -= n1 * 365;
  let year = n400 * 400 + 1 + n100 * 100 + n4 * 4 + n1;
  if (n1 === 4 || n100 === 4) return [year - 1, 12, 31];
  const leap = n1 === 3 && (n4 !== 24 || n100 === 3);
  let month = (n + 50) >> 5;
  let preceding = (DAYS_BEFORE_MONTH[month] ?? 0) + (month > 2 && leap ? 1 : 0);
  if (preceding > n) {
    month -= 1;
    preceding -= (DAYS_IN_MONTH[month] ?? 0) + (month === 2 && leap ? 1 : 0);
  }
  year += 0;
  return [year, month, n - preceding + 1];
}

const EPOCH_ORD = 719163; // date(1970, 1, 1).toordinal()
const DAY_US = 86400000000n;

function checkDate(year: number, month: number, day: number): void {
  if (year < 1 || year > 9999) throw new PyValueError(`year ${year} is out of range`);
  if (month < 1 || month > 12) throw new PyValueError("month must be in 1..12");
  if (day < 1 || day > daysInMonth(year, month)) throw new PyValueError("day is out of range for month");
}

function checkTime(hour: number, minute: number, second: number, microsecond: number): void {
  if (hour < 0 || hour > 23) throw new PyValueError("hour must be in 0..23");
  if (minute < 0 || minute > 59) throw new PyValueError("minute must be in 0..59");
  if (second < 0 || second > 59) throw new PyValueError("second must be in 0..59");
  if (microsecond < 0 || microsecond > 999999) throw new PyValueError("microsecond must be in 0..999999");
}

/** repr(timedelta(microseconds=us)). */
export function timedeltaRepr(us: number): string {
  const dayUs = 86400000000;
  const days = Math.floor(us / dayUs);
  let rest = us - days * dayUs;
  const micro = rest % 1000000;
  rest = (rest - micro) / 1000000;
  const parts: string[] = [];
  if (days !== 0) parts.push(`days=${days}`);
  if (rest !== 0) parts.push(`seconds=${rest}`);
  if (micro !== 0) parts.push(`microseconds=${micro}`);
  return `datetime.timedelta(${parts.length === 0 ? "0" : parts.join(", ")})`;
}

function checkOffset(us: number): void {
  if (us <= -86400000000 || us >= 86400000000) {
    throw new PyValueError(
      "offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24), " +
        `not ${timedeltaRepr(us)}.`,
    );
  }
}

/** datetime.date. */
export class PyDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  constructor(year: number, month: number, day: number) {
    checkDate(year, month, day);
    this.year = year;
    this.month = month;
    this.day = day;
  }
}

/** datetime.datetime, naive (`utcoffset` null) or with a fixed offset in microseconds east of UTC. */
export class PyDateTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly microsecond: number;
  readonly utcoffset: number | null;
  constructor(
    year: number,
    month: number,
    day: number,
    hour = 0,
    minute = 0,
    second = 0,
    microsecond = 0,
    utcoffset: number | null = null,
  ) {
    checkDate(year, month, day);
    checkTime(hour, minute, second, microsecond);
    if (utcoffset !== null) checkOffset(utcoffset);
    this.year = year;
    this.month = month;
    this.day = day;
    this.hour = hour;
    this.minute = minute;
    this.second = second;
    this.microsecond = microsecond;
    this.utcoffset = utcoffset;
  }
}

/** Microseconds since 1970-01-01T00:00:00 of the wall time (naive), or of the UTC instant (aware). */
export function epochMicros(dt: PyDateTime): bigint {
  const days = BigInt(ymdToOrd(dt.year, dt.month, dt.day) - EPOCH_ORD);
  const us = BigInt(((dt.hour * 60 + dt.minute) * 60 + dt.second) * 1000000 + dt.microsecond);
  return days * DAY_US + us - BigInt(dt.utcoffset ?? 0);
}

/** The datetime `us` microseconds after the epoch, at `utcoffset` (null: naive). */
export function fromEpochMicros(us: bigint, utcoffset: number | null = 0): PyDateTime {
  const local = us + BigInt(utcoffset ?? 0);
  let days = local / DAY_US;
  let rest = local % DAY_US;
  if (rest < 0n) {
    rest += DAY_US;
    days -= 1n;
  }
  const ord = Number(days) + EPOCH_ORD;
  if (ord < 1 || ord > 3652059) throw new PyValueError("date value out of range");
  const [y, m, d] = ordToYmd(ord);
  const r = Number(rest);
  const micro = r % 1000000;
  const secs = (r - micro) / 1000000;
  return new PyDateTime(y, m, d, Math.floor(secs / 3600), Math.floor(secs / 60) % 60, secs % 60, micro, utcoffset);
}

/** datetime.now(timezone.utc), to the millisecond JavaScript's clock gives. */
export function utcNow(): PyDateTime {
  return fromEpochMicros(BigInt(Date.now()) * 1000n, 0);
}

/** dt + timedelta(microseconds=us). */
export function addMicros(dt: PyDateTime, us: bigint | number): PyDateTime {
  const offset = dt.utcoffset;
  const wall = epochMicros(dt) + BigInt(offset ?? 0) + BigInt(us);
  return fromEpochMicros(wall - BigInt(offset ?? 0), offset);
}

/** dt + timedelta(seconds=s), s rounded to whole microseconds half to even. */
export function addSeconds(dt: PyDateTime, s: number): PyDateTime {
  const whole = Math.trunc(s);
  const frac = s - whole;
  const fracUs = frac * 1e6;
  const f = Math.floor(fracUs);
  const d = fracUs - f;
  const us = d > 0.5 || (d === 0.5 && f % 2 !== 0) ? f + 1 : f;
  return addMicros(dt, BigInt(whole) * 1000000n + BigInt(us));
}

/** dt.replace(microsecond=0). */
export function replaceMicrosecond(dt: PyDateTime, microsecond = 0): PyDateTime {
  return new PyDateTime(dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second, microsecond, dt.utcoffset);
}

/** (a - b).total_seconds(). Both naive or both aware, as Python requires. */
export function totalSeconds(a: PyDateTime, b: PyDateTime): number {
  if ((a.utcoffset === null) !== (b.utcoffset === null)) {
    throw new PyTypeError("can't subtract offset-naive and offset-aware datetimes");
  }
  return trueDiv(epochMicros(a) - epochMicros(b), 1000000n);
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** dt.strftime(fmt) for %Y %m %d %H %M %S %%. %Y is four digits (glibc writes year 5 as "5", macOS as "0005";
 * no script reaches a year before 1000). */
export function strftime(dt: PyDateTime | PyDate, fmt: string): string {
  const time = dt instanceof PyDateTime ? dt : null;
  let out = "";
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c !== "%") {
      out += c;
      continue;
    }
    const d = fmt[++i] ?? "";
    switch (d) {
      case "Y":
        out += pad(dt.year, 4);
        break;
      case "m":
        out += pad(dt.month, 2);
        break;
      case "d":
        out += pad(dt.day, 2);
        break;
      case "H":
        out += pad(time?.hour ?? 0, 2);
        break;
      case "M":
        out += pad(time?.minute ?? 0, 2);
        break;
      case "S":
        out += pad(time?.second ?? 0, 2);
        break;
      case "%":
        out += "%";
        break;
      default:
        throw new PyValueError(`strftime: directive %${d} is not supported`);
    }
  }
  return out;
}

function formatOffset(off: number): string {
  let sign = "+";
  if (off < 0) {
    sign = "-";
    off = -off;
  }
  const us = off % 1000000;
  const total = (off - us) / 1000000;
  const hh = Math.floor(total / 3600);
  const mm = Math.floor(total / 60) % 60;
  const ss = total % 60;
  let out = `${sign}${pad(hh, 2)}:${pad(mm, 2)}`;
  if (ss !== 0 || us !== 0) {
    out += `:${pad(ss, 2)}`;
    if (us !== 0) out += `.${pad(us, 6)}`;
  }
  return out;
}

/** date.isoformat() / datetime.isoformat(). */
export function isoformat(dt: PyDateTime | PyDate, sep = "T"): string {
  const date = `${pad(dt.year, 4)}-${pad(dt.month, 2)}-${pad(dt.day, 2)}`;
  if (!(dt instanceof PyDateTime)) return date;
  let out = `${date}${sep}${pad(dt.hour, 2)}:${pad(dt.minute, 2)}:${pad(dt.second, 2)}`;
  if (dt.microsecond !== 0) out += `.${pad(dt.microsecond, 6)}`;
  if (dt.utcoffset !== null) out += formatOffset(dt.utcoffset);
  return out;
}

// strptime: _strptime's regex for each directive, matched with backtracking, IGNORECASE, Unicode \d.
type CharTest = (ch: string) => boolean;
const anyDigit: CharTest = (ch) => unicodeDigitValue(ch) !== undefined && !pyUnassigned(ch.codePointAt(0) ?? 0);
const oneOf = (chars: string): CharTest => (ch) => chars.includes(ch);
const DIRECTIVES: Record<string, CharTest[][]> = {
  d: [[oneOf("3"), oneOf("01")], [oneOf("12"), anyDigit], [oneOf("0"), oneOf("123456789")], [oneOf("123456789")], [oneOf(" "), oneOf("123456789")]],
  H: [[oneOf("2"), oneOf("0123")], [oneOf("01"), anyDigit], [anyDigit]],
  M: [[oneOf("012345"), anyDigit], [anyDigit]],
  S: [[oneOf("6"), oneOf("01")], [oneOf("012345"), anyDigit], [anyDigit]],
  m: [[oneOf("1"), oneOf("012")], [oneOf("0"), oneOf("123456789")], [oneOf("123456789")]],
  Y: [[anyDigit, anyDigit, anyDigit, anyDigit]],
};

type Token = { kind: "lit"; ch: string } | { kind: "space" } | { kind: "dir"; name: string };

function literalMatches(want: string, ch: string): boolean {
  if (want === ch) return true;
  const w = want.toLowerCase();
  if (w >= "a" && w <= "z" && w === ch.toLowerCase() && ch.length === 1 && ch.charCodeAt(0) < 0x80) return true;
  // re.IGNORECASE folds these two non-ASCII characters onto ASCII letters.
  return (w === "k" && ch === "K") || (w === "s" && ch === "ſ");
}

function digitsValue(chars: string[]): number {
  let v = 0;
  for (const ch of chars) v = v * 10 + (unicodeDigitValue(ch) ?? 0);
  return v;
}

/** datetime.strptime(text, fmt) for formats of %Y %m %d %H %M %S and literal characters: a naive datetime. */
export function strptime(text: string, fmt: string): PyDateTime {
  const tokens: Token[] = [];
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i] ?? "";
    if (c === "%") {
      const d = fmt[++i] ?? "";
      if (d === "%") tokens.push({ kind: "lit", ch: "%" });
      else if (d in DIRECTIVES) tokens.push({ kind: "dir", name: d });
      else throw new PyValueError(`strptime: directive %${d} is not supported`);
    } else if (isSpaceCode(c.charCodeAt(0))) {
      while (i + 1 < fmt.length && isSpaceCode(fmt.charCodeAt(i + 1))) i++;
      tokens.push({ kind: "space" });
    } else tokens.push({ kind: "lit", ch: c });
  }
  const chars = cpArray(text);
  const groups: Record<string, string[]> = {};
  const match = (t: number, pos: number): number => {
    const tok = tokens[t];
    if (tok === undefined) return pos;
    if (tok.kind === "lit") {
      return pos < chars.length && literalMatches(tok.ch, chars[pos] ?? "") ? match(t + 1, pos + 1) : -1;
    }
    if (tok.kind === "space") {
      let end = pos;
      while (end < chars.length && isSpace(chars[end] ?? "")) end++;
      // \s+ is greedy: try the longest run first.
      for (let e = end; e > pos; e--) {
        const r = match(t + 1, e);
        if (r >= 0) return r;
      }
      return -1;
    }
    for (const alt of DIRECTIVES[tok.name] ?? []) {
      if (pos + alt.length > chars.length) continue;
      let ok = true;
      for (let k = 0; k < alt.length; k++) {
        if (!(alt[k] ?? anyDigit)(chars[pos + k] ?? "")) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const r = match(t + 1, pos + alt.length);
      if (r >= 0) {
        groups[tok.name] = chars.slice(pos, pos + alt.length);
        return r;
      }
    }
    return -1;
  };
  const end = match(0, 0);
  if (end < 0) throw new PyValueError(`time data ${strRepr(text)} does not match format ${strRepr(fmt)}`);
  if (end !== chars.length) throw new PyValueError(`unconverted data remains: ${chars.slice(end).join("")}`);
  const value = (k: string, dflt: number): number => {
    const g = groups[k];
    return g === undefined ? dflt : digitsValue(g.filter((ch) => ch !== " "));
  };
  return new PyDateTime(value("Y", 1900), value("m", 1), value("d", 1), value("H", 0), value("M", 0), value("S", 0));
}

// ISO 8601 parsing lives below, after difflib (fromisoformat, dateFromisoformat).

// ---------------------------------------------------------------------------------------------------------------
// difflib: SequenceMatcher (no isjunk), unified_diff, get_close_matches; a port of CPython 3.11's difflib.py.

export type Opcode = [tag: "replace" | "delete" | "insert" | "equal", i1: number, i2: number, j1: number, j2: number];
type Match = [number, number, number];

/** difflib.SequenceMatcher(None, a, b, autojunk). Elements compare with ===; a str is given as cpArray(str). */
export class SequenceMatcher {
  a: readonly string[] = [];
  b: readonly string[] = [];
  readonly autojunk: boolean;
  private b2j = new Map<string, number[]>();
  private matchingBlocks: Match[] | null = null;
  private opcodes: Opcode[] | null = null;
  private fullbcount: Map<string, number> | null = null;

  constructor(a: readonly string[] = [], b: readonly string[] = [], autojunk = true) {
    this.autojunk = autojunk;
    this.setSeq1(a);
    this.setSeq2(b);
  }

  setSeq1(a: readonly string[]): void {
    if (a === this.a) return;
    this.a = a;
    this.matchingBlocks = null;
    this.opcodes = null;
  }

  setSeq2(b: readonly string[]): void {
    if (b === this.b) return;
    this.b = b;
    this.matchingBlocks = null;
    this.opcodes = null;
    this.fullbcount = null;
    this.chainB();
  }

  private chainB(): void {
    const b = this.b;
    const b2j = new Map<string, number[]>();
    b.forEach((elt, i) => {
      let idx = b2j.get(elt);
      if (idx === undefined) {
        idx = [];
        b2j.set(elt, idx);
      }
      idx.push(i);
    });
    const popular = new Set<string>();
    const n = b.length;
    if (this.autojunk && n >= 200) {
      const ntest = Math.floor(n / 100) + 1;
      for (const [elt, idxs] of b2j) if (idxs.length > ntest) popular.add(elt);
      for (const elt of popular) b2j.delete(elt);
    }
    this.b2j = b2j;
  }

  findLongestMatch(alo = 0, ahi?: number, blo = 0, bhi?: number): Match {
    const a = this.a;
    const b = this.b;
    const b2j = this.b2j;
    const hiA = ahi ?? a.length;
    const hiB = bhi ?? b.length;
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    const nothing: number[] = [];
    for (let i = alo; i < hiA; i++) {
      const newj2len = new Map<number, number>();
      for (const j of b2j.get(a[i] ?? "") ?? nothing) {
        if (j < blo) continue;
        if (j >= hiB) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = newj2len;
    }
    // No isjunk, so bjunk is empty: only the two "not junk" extensions can move the match.
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti -= 1;
      bestj -= 1;
      bestsize += 1;
    }
    while (besti + bestsize < hiA && bestj + bestsize < hiB && a[besti + bestsize] === b[bestj + bestsize]) {
      bestsize += 1;
    }
    return [besti, bestj, bestsize];
  }

  getMatchingBlocks(): Match[] {
    if (this.matchingBlocks !== null) return this.matchingBlocks;
    const la = this.a.length;
    const lb = this.b.length;
    const queue: [number, number, number, number][] = [[0, la, 0, lb]];
    const blocks: Match[] = [];
    while (queue.length > 0) {
      const [alo, ahi, blo, bhi] = queue.pop() ?? [0, 0, 0, 0];
      const x = this.findLongestMatch(alo, ahi, blo, bhi);
      const [i, j, k] = x;
      if (k) {
        blocks.push(x);
        if (alo < i && blo < j) queue.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
      }
    }
    blocks.sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2]);
    let i1 = 0;
    let j1 = 0;
    let k1 = 0;
    const nonAdjacent: Match[] = [];
    for (const [i2, j2, k2] of blocks) {
      if (i1 + k1 === i2 && j1 + k1 === j2) k1 += k2;
      else {
        if (k1) nonAdjacent.push([i1, j1, k1]);
        i1 = i2;
        j1 = j2;
        k1 = k2;
      }
    }
    if (k1) nonAdjacent.push([i1, j1, k1]);
    nonAdjacent.push([la, lb, 0]);
    this.matchingBlocks = nonAdjacent;
    return nonAdjacent;
  }

  getOpcodes(): Opcode[] {
    if (this.opcodes !== null) return this.opcodes;
    let i = 0;
    let j = 0;
    const answer: Opcode[] = [];
    for (const [ai, bj, size] of this.getMatchingBlocks()) {
      let tag: Opcode[0] | "" = "";
      if (i < ai && j < bj) tag = "replace";
      else if (i < ai) tag = "delete";
      else if (j < bj) tag = "insert";
      if (tag) answer.push([tag, i, ai, j, bj]);
      i = ai + size;
      j = bj + size;
      if (size) answer.push(["equal", ai, i, bj, j]);
    }
    this.opcodes = answer;
    return answer;
  }

  getGroupedOpcodes(n = 3): Opcode[][] {
    let codes: Opcode[] = this.getOpcodes().map((c) => [...c] as Opcode);
    if (codes.length === 0) codes = [["equal", 0, 1, 0, 1]];
    const first = codes[0];
    if (first !== undefined && first[0] === "equal") {
      const [tag, i1, i2, j1, j2] = first;
      codes[0] = [tag, Math.max(i1, i2 - n), i2, Math.max(j1, j2 - n), j2];
    }
    const last = codes[codes.length - 1];
    if (last !== undefined && last[0] === "equal") {
      const [tag, i1, i2, j1, j2] = last;
      codes[codes.length - 1] = [tag, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)];
    }
    const nn = n + n;
    const groups: Opcode[][] = [];
    let group: Opcode[] = [];
    for (const code of codes) {
      let [tag, i1, i2, j1, j2] = code;
      if (tag === "equal" && i2 - i1 > nn) {
        group.push([tag, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)]);
        groups.push(group);
        group = [];
        i1 = Math.max(i1, i2 - n);
        j1 = Math.max(j1, j2 - n);
      }
      group.push([tag, i1, i2, j1, j2]);
    }
    if (group.length > 0 && !(group.length === 1 && group[0]?.[0] === "equal")) groups.push(group);
    return groups;
  }

  ratio(): number {
    let matches = 0;
    for (const m of this.getMatchingBlocks()) matches += m[2];
    return calculateRatio(matches, this.a.length + this.b.length);
  }

  quickRatio(): number {
    if (this.fullbcount === null) {
      const full = new Map<string, number>();
      for (const elt of this.b) full.set(elt, (full.get(elt) ?? 0) + 1);
      this.fullbcount = full;
    }
    const fullbcount = this.fullbcount;
    const avail = new Map<string, number>();
    let matches = 0;
    for (const elt of this.a) {
      const numb = avail.has(elt) ? (avail.get(elt) ?? 0) : (fullbcount.get(elt) ?? 0);
      avail.set(elt, numb - 1);
      if (numb > 0) matches += 1;
    }
    return calculateRatio(matches, this.a.length + this.b.length);
  }

  realQuickRatio(): number {
    const la = this.a.length;
    const lb = this.b.length;
    return calculateRatio(Math.min(la, lb), la + lb);
  }
}

function calculateRatio(matches: number, length: number): number {
  return length ? (2.0 * matches) / length : 1.0;
}

function formatRangeUnified(start: number, stop: number): string {
  let beginning = start + 1;
  const length = stop - start;
  if (length === 1) return `${beginning}`;
  if (!length) beginning -= 1;
  return `${beginning},${length}`;
}

/** list(difflib.unified_diff(a, b, fromfile, tofile, fromfiledate, tofiledate, n, lineterm)). */
export function unifiedDiff(
  a: readonly string[],
  b: readonly string[],
  fromfile = "",
  tofile = "",
  fromfiledate = "",
  tofiledate = "",
  n = 3,
  lineterm = "\n",
): string[] {
  const out: string[] = [];
  let started = false;
  for (const group of new SequenceMatcher(a, b).getGroupedOpcodes(n)) {
    if (!started) {
      started = true;
      const fromdate = fromfiledate ? `\t${fromfiledate}` : "";
      const todate = tofiledate ? `\t${tofiledate}` : "";
      out.push(`--- ${fromfile}${fromdate}${lineterm}`);
      out.push(`+++ ${tofile}${todate}${lineterm}`);
    }
    const first = group[0];
    const last = group[group.length - 1];
    if (first === undefined || last === undefined) continue;
    out.push(`@@ -${formatRangeUnified(first[1], last[2])} +${formatRangeUnified(first[3], last[4])} @@${lineterm}`);
    for (const [tag, i1, i2, j1, j2] of group) {
      if (tag === "equal") {
        for (const line of a.slice(i1, i2)) out.push(" " + line);
        continue;
      }
      if (tag === "replace" || tag === "delete") for (const line of a.slice(i1, i2)) out.push("-" + line);
      if (tag === "replace" || tag === "insert") for (const line of b.slice(j1, j2)) out.push("+" + line);
    }
  }
  return out;
}

/** difflib.get_close_matches(word, possibilities, n, cutoff). */
export function getCloseMatches(word: string, possibilities: Iterable<string>, n = 3, cutoff = 0.6): string[] {
  if (!(n > 0)) throw new PyValueError(`n must be > 0: ${pyRepr(n)}`);
  if (!(cutoff >= 0.0 && cutoff <= 1.0)) throw new PyValueError(`cutoff must be in [0.0, 1.0]: ${pyRepr(cutoff)}`);
  const result: [number, string][] = [];
  const s = new SequenceMatcher();
  s.setSeq2(cpArray(word));
  for (const x of possibilities) {
    s.setSeq1(cpArray(x));
    if (s.realQuickRatio() >= cutoff && s.quickRatio() >= cutoff && s.ratio() >= cutoff) result.push([s.ratio(), x]);
  }
  // heapq.nlargest(n, result): the largest (score, x) tuples, largest first.
  result.sort((p, q) => (p[0] !== q[0] ? q[0] - p[0] : compareCodePoints(q[1], p[1])));
  return result.slice(0, n).map(([, x]) => x);
}

// ---------------------------------------------------------------------------------------------------------------
// datetime.fromisoformat / date.fromisoformat (CPython 3.11's C implementation).

// The C code works on the string's UTF-8 bytes, NUL-terminated, and reads past an end it was given until a
// non-digit stops it; so does this port (a read past the buffer is the terminating 0).

class Bytes {
  readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  at(i: number): number {
    return i >= 0 && i < this.b.length ? (this.b[i] ?? 0) : 0;
  }
}

function isDigitByte(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

/** parse_digits: [value, next position], or null on a non-digit. */
function parseDigits(s: Bytes, p: number, n: number, start = 0): [number, number] | null {
  let v = start;
  for (let i = 0; i < n; i++) {
    const t = s.at(p++) - 0x30;
    if (t < 0 || t > 9) return null;
    v = v * 10 + t;
  }
  return [v, p];
}

// The ISO-week path runs the C calendar code on a year 0 too (its assert is compiled out), with C's truncating
// division and remainder, and reports what comes out of it. These are those functions with C arithmetic.
const cdiv = (a: number, b: number): number => Math.trunc(a / b);
const crem = (a: number, b: number): number => a - cdiv(a, b) * b;

function cYmdToOrd(y: number, m: number, d: number): number {
  const z = y - 1;
  const before = z * 365 + cdiv(z, 4) - cdiv(z, 100) + cdiv(z, 400);
  return before + (DAYS_BEFORE_MONTH[m] ?? 0) + (m > 2 && isLeap(y) ? 1 : 0) + d;
}

function weekday(y: number, m: number, d: number): number {
  return crem(cYmdToOrd(y, m, d) + 6, 7);
}

function isoWeek1Monday(year: number): number {
  const firstDay = cYmdToOrd(year, 1, 1);
  const firstWeekday = crem(firstDay + 6, 7);
  let week1Monday = firstDay - firstWeekday;
  if (firstWeekday > 3) week1Monday += 7;
  return week1Monday;
}

/** CPython's ord_to_ymd with C arithmetic. Past its domain (ordinal < 1) the month can leave 1..12, which
 * new_datetime then reports; a table read out of bounds there counts as 0. */
function cOrdToYmd(ordinal: number): [number, number, number] {
  ordinal -= 1;
  const n400 = cdiv(ordinal, 146097);
  let n = crem(ordinal, 146097);
  let year = n400 * 400 + 1;
  const n100 = cdiv(n, 36524);
  n = crem(n, 36524);
  const n4 = cdiv(n, 1461);
  n = crem(n, 1461);
  const n1 = cdiv(n, 365);
  n = crem(n, 365);
  year += n100 * 100 + n4 * 4 + n1;
  if (n1 === 4 || n100 === 4) return [year - 1, 12, 31];
  const leap = n1 === 3 && (n4 !== 24 || n100 === 3);
  let month = (n + 50) >> 5;
  let preceding = (DAYS_BEFORE_MONTH[month] ?? 0) + (month > 2 && leap ? 1 : 0);
  if (preceding > n) {
    month -= 1;
    preceding -= month >= 1 && month <= 12 ? daysInMonth(year, month) : 0;
  }
  return [year, month, n - preceding + 1];
}

/** parse_isoformat_date: [rv, year, month, day]. */
function parseIsoDate(s: Bytes, base: number, len: number): [number, number, number, number] {
  let p = base;
  const y = parseDigits(s, p, 4);
  if (y === null) return [-1, 0, 0, 0];
  let year = y[0];
  p = y[1];
  const usesSeparator = s.at(p) === 0x2d;
  if (usesSeparator) p++;
  if (s.at(p) === 0x57) {
    p++;
    const w = parseDigits(s, p, 2);
    if (w === null) return [-3, 0, 0, 0];
    const isoWeek = w[0];
    p = w[1];
    let isoDay: number;
    if (p - base < len) {
      if (usesSeparator && s.at(p++) !== 0x2d) return [-2, 0, 0, 0];
      const d = parseDigits(s, p, 1);
      if (d === null) return [-4, 0, 0, 0];
      isoDay = d[0];
    } else isoDay = 1;
    if (isoWeek <= 0 || isoWeek >= 53) {
      let outOfRange = true;
      if (isoWeek === 53) {
        const first = weekday(year, 1, 1);
        if (first === 3 || (first === 2 && isLeap(year))) outOfRange = false;
      }
      if (outOfRange) return [-5, 0, 0, 0];
    }
    if (isoDay <= 0 || isoDay >= 8) return [-6, 0, 0, 0];
    const [yy, mm, dd] = cOrdToYmd(isoWeek1Monday(year) + (isoWeek - 1) * 7 + isoDay - 1);
    return [0, yy, mm, dd];
  }
  const m = parseDigits(s, p, 2);
  if (m === null) return [-1, 0, 0, 0];
  p = m[1];
  if (usesSeparator && s.at(p++) !== 0x2d) return [-2, 0, 0, 0];
  const d = parseDigits(s, p, 2);
  if (d === null) return [-1, 0, 0, 0];
  year += 0;
  return [0, year, m[0], d[0]];
}

/** parse_hh_mm_ss_ff: [rv, hour, minute, second, microsecond]. */
function parseHhMmSsFf(s: Bytes, start: number, end: number): [number, number, number, number, number] {
  const vals = [0, 0, 0];
  let us = 0;
  let p = start;
  let hasSeparator = true;
  let broke = false;
  for (let i = 0; i < 3; i++) {
    const r = parseDigits(s, p, 2);
    if (r === null) return [-3, 0, 0, 0, 0];
    vals[i] = r[0];
    p = r[1];
    const c = s.at(p++);
    if (i === 0) hasSeparator = c === 0x3a;
    if (p >= end) return [c !== 0 ? 1 : 0, vals[0] ?? 0, vals[1] ?? 0, vals[2] ?? 0, 0];
    else if (hasSeparator && c === 0x3a) continue;
    else if (c === 0x2e || c === 0x2c) {
      broke = true;
      break;
    } else if (!hasSeparator) --p;
    else return [-4, 0, 0, 0, 0];
  }
  void broke;
  const lenRemains = end - p;
  const toParse = lenRemains >= 6 ? 6 : lenRemains;
  const f = parseDigits(s, p, toParse);
  if (f === null) return [-3, 0, 0, 0, 0];
  us = f[0];
  p = f[1];
  const correction = [100000, 10000, 1000, 100, 10];
  // toParse 0 indexes correction[-1] in C, which multiplies a 0: the result is 0 either way.
  if (toParse < 6) us *= toParse >= 1 ? (correction[toParse - 1] ?? 1) : 0;
  while (isDigitByte(s.at(p))) ++p;
  return [s.at(p) !== 0 ? 1 : 0, vals[0] ?? 0, vals[1] ?? 0, vals[2] ?? 0, us];
}

/** parse_isoformat_time: [rv, hour, minute, second, us, tzoffset seconds, tz microseconds]. */
function parseIsoTime(s: Bytes, start: number, len: number): number[] {
  const end = start + len;
  let tz = start;
  do {
    const c = s.at(tz);
    if (c === 0x5a || c === 0x2b || c === 0x2d) break;
  } while (++tz < end);
  const t = parseHhMmSsFf(s, start, tz);
  const [rv0, hour, minute, second, us] = t;
  if (rv0 < 0) return [rv0];
  if (tz === end) return rv0 === 1 ? [-5] : [0, hour, minute, second, us, 0, 0];
  if (s.at(tz) === 0x5a) return s.at(tz + 1) !== 0 ? [-5] : [1, hour, minute, second, us, 0, 0];
  const sign = s.at(tz) === 0x2d ? -1 : 1;
  const z = parseHhMmSsFf(s, tz + 1, end);
  const off = sign * (z[1] * 3600 + z[2] * 60 + z[3]);
  return z[0] !== 0 ? [-5] : [1, hour, minute, second, us, off, sign * z[4]];
}

function findSeparator(s: Bytes, len: number): number {
  if (len === 7) return 7;
  if (s.at(4) === 0x2d) {
    if (s.at(5) === 0x57) {
      if (len < 8) return -1;
      if (len > 8 && s.at(8) === 0x2d) {
        if (len === 9) return -1;
        if (len > 10 && isDigitByte(s.at(10))) return 8;
        return 10;
      }
      return 8;
    }
    return 10;
  }
  if (s.at(4) === 0x57) {
    let idx = 7;
    for (; idx < len; ++idx) if (!isDigitByte(s.at(idx))) break;
    if (idx < 9) return idx;
    return idx % 2 === 0 ? 7 : 8;
  }
  return 8;
}

const utf8 = new TextEncoder();

/** UTF-8 bytes, or null where Python's encoder would refuse (a lone surrogate). */
function utf8Strict(text: string): Uint8Array | null {
  return text.isWellFormed() ? utf8.encode(text) : null;
}

function invalid(text: string): PyValueError {
  return new PyValueError(`Invalid isoformat string: ${strRepr(text)}`);
}

/** datetime.fromisoformat(text), CPython 3.11's C implementation. */
export function fromisoformat(text: string): PyDateTime {
  // _sanitize_isoformat_str: too short is invalid; a surrogate at a separator position becomes 'T'.
  const cps = cpArray(text);
  if (cps.length < 7) throw invalid(text);
  let clean = text;
  for (const pos of [7, 8, 10]) {
    if (pos > cps.length) break;
    const cp = (cps[pos] ?? "").codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) {
      clean = [...cps.slice(0, pos), "T", ...cps.slice(pos + 1)].join("");
      break;
    }
  }
  const bytes = utf8Strict(clean);
  if (bytes === null) throw invalid(text);
  const s = new Bytes(bytes);
  let len = bytes.length;
  const sepLoc = findSeparator(s, len);
  let [rv, year, month, day] = parseIsoDate(s, 0, sepLoc < 0 ? Number.MAX_SAFE_INTEGER : sepLoc);
  let hour = 0;
  let minute = 0;
  let second = 0;
  let us = 0;
  let tzoffset = 0;
  let tzusec = 0;
  if (!rv && len > sepLoc) {
    let p = sepLoc;
    const c = s.at(p);
    if ((c & 0x80) === 0) p += 1;
    else if ((c & 0xf0) === 0xe0) p += 3;
    else if ((c & 0xf0) === 0xf0) p += 4;
    else p += 2;
    len -= p;
    const t = parseIsoTime(s, p, len);
    rv = t[0] ?? -3;
    if (rv >= 0) [, hour = 0, minute = 0, second = 0, us = 0, tzoffset = 0, tzusec = 0] = t;
  }
  if (rv < 0) throw invalid(text);
  let offset: number | null = null;
  if (rv === 1) offset = tzoffset === 0 ? 0 : tzoffset * 1000000 + tzusec;
  // tzinfo_from_isoformat_results runs before new_datetime, so a bad offset is reported before a bad date.
  if (offset !== null) checkOffset(offset);
  return new PyDateTime(year, month, day, hour, minute, second, us, offset);
}

/** date.fromisoformat(text), CPython 3.11's C implementation. */
export function dateFromisoformat(text: string): PyDate {
  const bytes = utf8Strict(text);
  if (bytes === null) throw invalid(text);
  const len = bytes.length;
  const [rv, year, month, day] =
    len === 7 || len === 8 || len === 10 ? parseIsoDate(new Bytes(bytes), 0, len) : [-1, 0, 0, 0];
  if (rv < 0) throw invalid(text);
  return new PyDate(year, month, day);
}

export { PyDict };
