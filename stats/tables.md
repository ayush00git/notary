### A

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary rebuild = Flagsmith? | exposed C / V | SRM p | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 5 | 33/294 (11.2%) | 32/306 (10.5%) | 33/294 (11.2%) | 32/306 (10.5%) | 37.7% inconclusive | yes | 294 / 306 | 0.624 | P / P / P | NO WINNER |
| 2 | 6 | 37/307 (12.1%) | 35/293 (11.9%) | 37/307 (12.1%) | 35/293 (11.9%) | 48.4% inconclusive | yes | 307 / 293 | 0.568 | P / P / P | NO WINNER |
| 3 | 7 | 28/270 (10.4%) | 23/330 (7.0%) | 28/270 (10.4%) | 23/330 (7.0%) | 3.5% losing | yes | 270 / 330 | 0.014 | P / P / P | NO WINNER |
| 4 | 8 | 36/299 (12.0%) | 23/301 (7.6%) | 36/299 (12.0%) | 23/301 (7.6%) | 1.2% losing | yes | 299 / 301 | 0.935 | P / P / P | NO WINNER |
| 5 | 9 | 30/328 (9.1%) | 30/272 (11.0%) | 30/328 (9.1%) | 30/272 (11.0%) | 75.7% inconclusive | yes | 328 / 272 | 0.022 | P / P / P | NO WINNER |
| 6 | 10 | 35/306 (11.4%) | 33/294 (11.2%) | 35/306 (11.4%) | 33/294 (11.2%) | 46.7% inconclusive | yes | 306 / 294 | 0.624 | P / P / P | NO WINNER |
| 7 | 12 | 25/291 (8.6%) | 28/309 (9.1%) | 25/291 (8.6%) | 28/309 (9.1%) | 57.8% inconclusive | yes | 291 / 309 | 0.462 | P / P / P | NO WINNER |
| 8 | 11 | 33/319 (10.3%) | 27/281 (9.6%) | 33/319 (10.3%) | 27/281 (9.6%) | 37.8% inconclusive | yes | 319 / 281 | 0.121 | P / P / P | NO WINNER |
| 9 | 13 | 23/282 (8.2%) | 22/318 (6.9%) | 23/282 (8.2%) | 22/318 (6.9%) | 26.7% inconclusive | yes | 282 / 318 | 0.142 | P / P / P | NO WINNER |
| 10 | 14 | 29/296 (9.8%) | 34/304 (11.2%) | 29/296 (9.8%) | 34/304 (11.2%) | 69.8% inconclusive | yes | 296 / 304 | 0.744 | P / P / P | NO WINNER |
| 11 | 15 | 30/291 (10.3%) | 37/309 (12.0%) | 30/291 (10.3%) | 37/309 (12.0%) | 72.5% inconclusive | yes | 291 / 309 | 0.462 | P / P / P | NO WINNER |
| 12 | 16 | 33/278 (11.9%) | 38/322 (11.8%) | 33/278 (11.9%) | 38/322 (11.8%) | 49.0% inconclusive | yes | 278 / 322 | 0.072 | P / P / P | NO WINNER |
| 13 | 17 | 27/322 (8.4%) | 23/278 (8.3%) | 27/322 (8.4%) | 23/278 (8.3%) | 48.0% inconclusive | yes | 322 / 278 | 0.072 | P / P / P | NO WINNER |
| 14 | 18 | 36/300 (12.0%) | 31/300 (10.3%) | 36/300 (12.0%) | 31/300 (10.3%) | 24.3% inconclusive | yes | 300 / 300 | 1.000 | P / P / P | NO WINNER |
| 15 | 19 | 32/280 (11.4%) | 39/320 (12.2%) | 32/280 (11.4%) | 39/320 (12.2%) | 60.9% inconclusive | yes | 280 / 320 | 0.102 | P / P / P | NO WINNER |
| 16 | 20 | 18/303 (5.9%) | 33/297 (11.1%) | 18/303 (5.9%) | 33/297 (11.1%) | 95.1% winning | yes | 303 / 297 | 0.806 | P / P / P | CERTIFIABLE |

A totals: 16 runs; verdicts CERTIFIABLE 1, DON'T SHIP 0, NO WINNER 15; Flagsmith said winning 1, losing 2, inconclusive 13; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

### B

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary as-assigned | Notary rebuild = Flagsmith? | SRM p | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 101 | 21 | 31/287 (10.8%) | 58/313 (18.5%) | 31/287 (10.8%) | 58/313 (18.5%) | 97.8% winning | 97.8% winning | yes | 0.288 | P / P / P | CERTIFIABLE |
| 102 | 22 | 37/316 (11.7%) | 51/284 (18.0%) | 37/316 (11.7%) | 51/284 (18.0%) | 95.9% winning | 95.9% winning | yes | 0.191 | P / P / P | CERTIFIABLE |
| 103 | 23 | 37/314 (11.8%) | 55/286 (19.2%) | 37/314 (11.8%) | 55/286 (19.2%) | 97.6% winning | 97.6% winning | yes | 0.253 | P / P / P | CERTIFIABLE |
| 104 | 24 | 33/304 (10.9%) | 37/296 (12.5%) | 33/304 (10.9%) | 37/296 (12.5%) | 72.0% inconclusive | 72.0% inconclusive | yes | 0.744 | P / P / P | NO WINNER |
| 105 | 25 | 29/296 (9.8%) | 60/304 (19.7%) | 29/296 (9.8%) | 60/304 (19.7%) | 99.1% winning | 99.1% winning | yes | 0.744 | P / P / P | CERTIFIABLE |
| 106 | 26 | 28/267 (10.5%) | 70/333 (21.0%) | 28/267 (10.5%) | 70/333 (21.0%) | 99.2% winning | 99.2% winning | yes | 0.007 | P / P / P | CERTIFIABLE |
| 107 | 27 | 38/296 (12.8%) | 51/304 (16.8%) | 38/296 (12.8%) | 51/304 (16.8%) | 88.2% inconclusive | 88.2% inconclusive | yes | 0.744 | P / P / P | NO WINNER |
| 108 | 28 | 40/294 (13.6%) | 59/306 (19.3%) | 40/294 (13.6%) | 59/306 (19.3%) | 94.1% inconclusive | 94.1% inconclusive | yes | 0.624 | P / P / P | NO WINNER |
| 109 | 29 | 30/302 (9.9%) | 49/298 (16.4%) | 30/302 (9.9%) | 49/298 (16.4%) | 96.6% winning | 96.6% winning | yes | 0.870 | P / P / P | CERTIFIABLE |
| 110 | 30 | 24/286 (8.4%) | 40/314 (12.7%) | 24/286 (8.4%) | 40/314 (12.7%) | 91.8% inconclusive | 91.8% inconclusive | yes | 0.253 | P / P / P | NO WINNER |
| 111 | 31 | 34/296 (11.5%) | 56/304 (18.4%) | 34/296 (11.5%) | 56/304 (18.4%) | 96.9% winning | 96.9% winning | yes | 0.744 | P / P / P | CERTIFIABLE |
| 112 | 32 | 29/289 (10.0%) | 47/311 (15.1%) | 29/289 (10.0%) | 47/311 (15.1%) | 93.5% inconclusive | 93.5% inconclusive | yes | 0.369 | P / P / P | NO WINNER |
| 113 | 33 | 32/285 (11.2%) | 59/315 (18.7%) | 32/285 (11.2%) | 59/315 (18.7%) | 97.5% winning | 97.5% winning | yes | 0.221 | P / P / P | CERTIFIABLE |
| 114 | 34 | 33/305 (10.8%) | 39/295 (13.2%) | 33/305 (10.8%) | 39/295 (13.2%) | 79.3% inconclusive | 79.3% inconclusive | yes | 0.683 | P / P / P | NO WINNER |
| 115 | 35 | 33/299 (11.0%) | 56/301 (18.6%) | 33/299 (11.0%) | 56/301 (18.6%) | 97.7% winning | 97.7% winning | yes | 0.935 | P / P / P | CERTIFIABLE |
| 116 | 36 | 40/297 (13.5%) | 48/303 (15.8%) | 40/297 (13.5%) | 48/303 (15.8%) | 77.5% inconclusive | 77.5% inconclusive | yes | 0.806 | P / P / P | NO WINNER |

B totals: 16 runs; verdicts CERTIFIABLE 9, DON'T SHIP 0, NO WINNER 7; Flagsmith said winning 9, losing 0, inconclusive 7; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

### C1

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary as-assigned | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 201 | 37 | 32/294 (10.9%) | 32/306 (10.5%) | 32/294 (10.9%) | 32/109 (29.4%) | 99.8% winning | 99.8% winning | 294 / 109 | 3.1e-20 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 202 | 38 | 29/313 (9.3%) | 27/287 (9.4%) | 29/313 (9.3%) | 27/101 (26.7%) | 99.6% winning | 99.6% winning | 313 / 101 | 2.0e-25 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 203 | 39 | 35/312 (11.2%) | 31/288 (10.8%) | 35/312 (11.2%) | 31/92 (33.7%) | 99.9% winning | 99.9% winning | 312 / 92 | 7.0e-28 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 204 | 40 | 28/299 (9.4%) | 33/301 (11.0%) | 28/299 (9.4%) | 33/115 (28.7%) | 99.8% winning | 99.8% winning | 299 / 115 | 1.5e-19 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 205 | 41 | 23/312 (7.4%) | 37/288 (12.8%) | 23/312 (7.4%) | 37/120 (30.8%) | 99.9% winning | 99.9% winning | 312 / 120 | 2.5e-20 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 206 | 42 | 30/291 (10.3%) | 24/309 (7.8%) | 30/291 (10.3%) | 24/97 (24.7%) | 99.1% winning | 99.1% winning | 291 / 97 | 6.9e-23 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 207 | 43 | 27/314 (8.6%) | 35/286 (12.2%) | 27/314 (8.6%) | 35/111 (31.5%) | 99.9% winning | 99.9% winning | 314 / 111 | 7.1e-23 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 208 | 44 | 32/315 (10.2%) | 20/285 (7.0%) | 32/315 (10.2%) | 20/99 (20.2%) | 97.1% winning | 97.1% winning | 315 / 99 | 2.5e-26 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 209 | 45 | 14/273 (5.1%) | 28/327 (8.6%) | 14/273 (5.1%) | 28/111 (25.2%) | 99.5% winning | 99.5% winning | 273 / 111 | 1.4e-16 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 210 | 46 | 30/297 (10.1%) | 32/303 (10.6%) | 30/297 (10.1%) | 32/108 (29.6%) | 99.8% winning | 99.8% winning | 297 / 108 | 5.9e-21 | 0 / 0 | P / P / **F** | DON'T SHIP |

C1 totals: 10 runs; verdicts CERTIFIABLE 0, DON'T SHIP 10, NO WINNER 0; Flagsmith said winning 10, losing 0, inconclusive 0; check fails: assignment 0, corrected 0, SRM 10; user errors 0; non-zero Conduit exits 0.

### C2

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary as-assigned | Notary untrusted-removed | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 301 | 47 | 1/131 (0.8%) | 56/469 (11.9%) | 1/131 (0.8%) | 29/411 (7.1%) | – collecting data | 94.5% inconclusive | – collecting data | 131 / 411 | 2.6e-33 | 123 / 58 | **F** / **F** / **F** | DON'T SHIP |
| 302 | 48 | 5/157 (3.2%) | 56/443 (12.6%) | 5/157 (3.2%) | 36/391 (9.2%) | 91.8% inconclusive | 96.9% winning | 93.8% inconclusive | 157 / 391 | 1.6e-23 | 95 / 52 | **F** / **F** / **F** | DON'T SHIP |
| 303 | 49 | 4/153 (2.6%) | 62/447 (13.9%) | 4/153 (2.6%) | 41/398 (10.3%) | – collecting data | 97.4% winning | – collecting data | 153 / 398 | 1.7e-25 | 100 / 49 | **F** / **F** / **F** | DON'T SHIP |
| 304 | 50 | 0/17 (0.0%) | 70/583 (12.0%) | 0/17 (0.0%) | 65/566 (11.5%) | – collecting data | 93.3% inconclusive | – collecting data | 17 / 566 | 1.9e-114 | 254 / 17 | **F** / **F** / **F** | DON'T SHIP |
| 305 | 51 | 0/29 (0.0%) | 57/571 (10.0%) | 0/29 (0.0%) | 48/533 (9.0%) | – collecting data | 86.5% inconclusive | – collecting data | 29 / 533 | 2.7e-100 | 222 / 38 | **F** / **F** / **F** | DON'T SHIP |
| 306 | 52 | 0/107 (0.0%) | 64/493 (13.0%) | 0/107 (0.0%) | 46/439 (10.5%) | – collecting data | 97.3% winning | – collecting data | 107 / 439 | 8.1e-46 | 133 / 54 | **F** / **F** / **F** | DON'T SHIP |
| 307 | 53 | 2/59 (3.4%) | 63/541 (11.6%) | 2/59 (3.4%) | 54/508 (10.6%) | – collecting data | 77.3% inconclusive | – collecting data | 59 / 508 | 2.6e-79 | 214 / 33 | **F** / **F** / **F** | DON'T SHIP |
| 308 | 54 | 2/33 (6.1%) | 44/567 (7.8%) | 2/33 (6.1%) | 35/534 (6.6%) | – collecting data | 84.7% inconclusive | – collecting data | 33 / 534 | 2.8e-98 | 223 / 33 | **F** / **F** / **F** | DON'T SHIP |
| 309 | 55 | 0/23 (0.0%) | 55/577 (9.5%) | 0/23 (0.0%) | 47/557 (8.4%) | – collecting data | 58.7% inconclusive | – collecting data | 23 / 557 | 6.2e-109 | 233 / 20 | **F** / **F** / **F** | DON'T SHIP |
| 310 | 56 | 1/64 (1.6%) | 61/536 (11.4%) | 1/64 (1.6%) | 56/511 (11.0%) | – collecting data | 96.7% winning | – collecting data | 64 / 511 | 1.5e-77 | 231 / 25 | **F** / **F** / **F** | DON'T SHIP |

C2 totals: 10 runs; verdicts CERTIFIABLE 0, DON'T SHIP 10, NO WINNER 0; Flagsmith said winning 0, losing 0, inconclusive 1; check fails: assignment 10, corrected 10, SRM 10; user errors 0; non-zero Conduit exits 0.

### C1fix

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary rebuild = Flagsmith? | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 211 | 57 | 39/298 (13.1%) | 23/302 (7.6%) | 39/298 (13.1%) | 23/302 (7.6%) | 0.2% losing | yes | 298 / 302 | 0.870 | 0 / 0 | P / P / P | NO WINNER |
| 212 | 60 | 21/300 (7.0%) | 33/300 (11.0%) | 21/300 (7.0%) | 33/300 (11.0%) | 91.3% inconclusive | yes | 300 / 300 | 1.000 | 0 / 0 | P / P / P | NO WINNER |

C1fix totals: 2 runs; verdicts CERTIFIABLE 0, DON'T SHIP 0, NO WINNER 2; Flagsmith said winning 0, losing 1, inconclusive 1; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

### C2fix

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary rebuild = Flagsmith? | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 311 | 58 | 31/310 (10.0%) | 25/290 (8.6%) | 31/310 (10.0%) | 25/290 (8.6%) | 26.6% inconclusive | yes | 310 / 290 | 0.414 | 0 / 0 | P / P / P | NO WINNER |
| 312 | 59 | 29/290 (10.0%) | 34/310 (11.0%) | 29/290 (10.0%) | 34/310 (11.0%) | 64.4% inconclusive | yes | 290 / 310 | 0.414 | 0 / 0 | P / P / P | NO WINNER |

C2fix totals: 2 runs; verdicts CERTIFIABLE 0, DON'T SHIP 0, NO WINNER 2; Flagsmith said winning 0, losing 0, inconclusive 2; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

### T1

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | exposed C / V | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|
| 500 | 3 | 38/329 (11.6%) | 18/271 (6.6%) | 38/329 (11.6%) | 18/81 (22.2%) | 96.8% winning | 329 / 81 | P / P / **F** | DON'T SHIP |

T1 totals: 1 runs; verdicts CERTIFIABLE 0, DON'T SHIP 1, NO WINNER 0; Flagsmith said winning 1, losing 0, inconclusive 0; check fails: assignment 0, corrected 0, SRM 1; user errors 0; non-zero Conduit exits 0.

### T2

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | exposed C / V | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| 500 | 4 | 10/230 (4.3%) | 46/370 (12.4%) | 10/230 (4.3%) | 29/339 (8.6%) | 91.6% inconclusive | 230 / 339 | 40 / 31 | **F** / **F** / **F** | DON'T SHIP |

T2 totals: 1 runs; verdicts CERTIFIABLE 0, DON'T SHIP 1, NO WINNER 0; Flagsmith said winning 0, losing 0, inconclusive 1; check fails: assignment 1, corrected 1, SRM 1; user errors 0; non-zero Conduit exits 0.

