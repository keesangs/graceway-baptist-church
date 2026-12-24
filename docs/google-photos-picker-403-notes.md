# Google Photos Picker Recovery Notes

## Official picker behavior

Google Photos Picker creates a short-lived session and returns a `pickerUri`. The web application should present that URI to the signed-in Google user. Appending `/autoclose` is supported for a web tab or window; it closes the picker tab when selection is complete. The Picker cannot run in an iframe.

After selection, the application should use the session status (`mediaItemsSet`) and the provider's recommended polling interval. The session should be deleted after selected media is retrieved. The authorization scope for this workflow is `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`.

The reported browser-level 403 therefore needs to be distinguished from an API-level 403: first check the full browser URL, the OAuth consent/test-user state, and whether the Google Photos Picker API is enabled for the same Google Cloud project as the OAuth client.

## Confirmed Bad Request diagnosis — December 23, 2026

The authenticated administrator's saved connection reported connected, but one explicit createPickerSession request failed with website HTTP500/Bad Request before a Picker session was created. A separate read-only refresh request for that same administrator returned Google token HTTP400, allowlisted error code invalid_grant, error description matching Bad Request, and no access token. No photos were selected, downloaded, imported, published or deleted; no connection or Google account settings were changed.

This confirms rejection of the stored refresh authorization, not an album metadata or image-download failure. Google documents invalid_grant during refresh as expired/invalidated authorization and requires fresh user consent. Its exact underlying cause (expiry, revocation, account policy, token limit, etc.) cannot be identified from this response alone. External OAuth applications in Testing normally receive seven-day refresh tokens when requesting the Picker scope; the actual Cloud project's publishing status has not been inspected and must not be asserted as the cause.

The existing sessions.create request uses a random UUIDv4 requestId and an empty PickingSession body, consistent with the current API contract. /autoclose is supported. Reauthorization should be an explicit administrator action using the existing consent flow, not automatic token retries, token revocation or deletion of the saved connection. Keep imports selected-only and drafts.

## Sources

- [Photo picking: what users see](https://developers.google.com/photos/picker/guides/picking-experience)
- [Create and manage sessions](https://developers.google.com/photos/picker/guides/sessions)
- [sessions.create reference](https://developers.google.com/photos/picker/reference/rest/v1/sessions/create)
- [Web-server OAuth errors and reauthorization](https://developers.google.com/identity/protocols/oauth2/web-server)
- [Refresh token expiration and Testing-mode rules](https://developers.google.com/identity/protocols/oauth2#expiration)
