# Privacy

Rate limiting identifies clients using `HMAC-SHA256` of their IP address and a random, process-only salt. IPv6 addresses are grouped by `/64`. The salt rotates and limiter state clears at UTC midnight.

This is **pseudonymisation, not anonymisation**: while the salt exists, a key can be linked to an IP, so treat it as personal data under UK GDPR ([ICO guidance](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/data-sharing/anonymisation/pseudonymisation/)). Raw IPs and keys stay in memory and are not logged or persisted.

**Data-owner confirmation needed:** whether this short-lived abuse-prevention processing is acceptable under the project brief and should be mentioned in the privacy notice.

Chat logs exclude message text, IP addresses, and client keys ([details](limits-and-costs.md#logs)).
