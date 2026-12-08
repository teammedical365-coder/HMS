# Findings, M1 ui run

Written 2026-12-04 from M1_ABHA_CREATION_VERIFICATION_SCAN_AND_SHARE.xlsx for a private entity. Each FAIL and CONDITIONAL PASS, its functionality, and the screen requirement that states the check for it: in its own functionality file, or in the one a row there hands it to.

| Case | Result | Functionality | Screen requirement stating its check |
|---|---|---|---|
| CRT_ABHA_104 | FAIL | Create ABHA by Aadhaar OTP (`create-abha-aadhaar-otp`) | yes: "The Aadhaar field takes 12 digits and nothing else. Fewer or more digits, a letter or a special character shows..." |
| CRT_ABHA_102 | FAIL | Create ABHA by Aadhaar OTP (`create-abha-aadhaar-otp`) | yes: "Show the terms and conditions word for word, with nothing cut, and require an explicit "I agree" before the Aadhaar..." and 5 more |
| VRFY_ABHA_301 | FAIL | Find a forgotten ABHA by mobile (`find-abha-mobile`) | yes: "The mobile field takes ten digits and nothing else. Anything else shows "Please enter a valid mobile number." and no..." |
| VRFY_ABHA_401 | FAIL | Log in with Aadhaar OTP (`login-aadhaar-otp`) | none, it hands the case to create-abha-aadhaar-otp, which states no check for its case of the same title: Catalogue issue to file, below |

## Catalogue issues to file

Not filed. Paste each into a new issue on the ABDM Developer Portal repository. Write the observed line in your own words, with no Aadhaar number, mobile, ABHA number, ABHA address or name.

### VRFY_ABHA_401: no screen requirement in login-aadhaar-otp

```text
Title: login-aadhaar-otp: no screen requirement states the check for VRFY_ABHA_401
Functionality: Log in with Aadhaar OTP (login-aadhaar-otp), references/functionalities/login-aadhaar-otp.md
Case: VRFY_ABHA_401, FAIL in a ui run for a private entity
Why: it hands the case to create-abha-aadhaar-otp, which states no check for its case of the same title
Expected Result: Display a relevant error message.
Observed: <one line, in your own words>
Asked: a screen requirement in the functionality file that states the check for VRFY_ABHA_401, so the next integrator builds for it before the test.
```
