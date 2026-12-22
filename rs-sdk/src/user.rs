//! User product API (`GET {product}/api/user`).
//!
//! Mirrors the Python SDK's `hypercli/user.py`. Auth introspection
//! (`GET {product}/api/auth/me`) lives on [`HyperCliClient::auth_me`].

use secrecy::ExposeSecret;
use serde::{Deserialize, Serialize};

use crate::types::{account_timestamp, Nullable};
use crate::{HyperCliClient, HyperCliError};

/// Current user profile.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct ApiUser {
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default = "default_active")]
    pub is_active: bool,
    #[serde(default, deserialize_with = "account_timestamp")]
    pub created_at: String,
    #[serde(default)]
    pub email_verified: Option<bool>,
    #[serde(default, deserialize_with = "account_timestamp")]
    pub updated_at: String,
    #[serde(default)]
    pub user_type: Option<String>,
    #[serde(default)]
    pub meta: Option<String>,
}

const fn default_active() -> bool {
    true
}

/// Canonical USER profile record (Backend `GET/PATCH /users/profile`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct UserProfile {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub profile: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

/// Omitted fields are left unchanged. `Nullable::Null` clears the profile;
/// a blank display name clears the name on the server.
#[derive(Clone, Debug, Default, Serialize)]
pub struct UserProfilePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<Nullable<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

/// Account-level profile image record (Backend `/users/profile-image`).
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct UserProfileImage {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub s3_key: Option<String>,
}

/// Values the current-user update accepts (ts `UpdateUserOptions`): omitted
/// fields preserve stored values; explicit `Some(Nullable::Null)` clears.
#[derive(Clone, Debug, Default, Serialize)]
pub struct UserUpdate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<Nullable<String>>,
}

/// Blocking client for the user API, obtained through
/// [`HyperCliClient::user`].
pub struct UserClient<'a> {
    pub(crate) client: &'a HyperCliClient,
}

impl UserClient<'_> {
    /// Get current user info.
    pub fn get(&self) -> Result<ApiUser, HyperCliError> {
        let url = self.client.product_endpoint("api/user");
        self.client.send_json(
            "user.get",
            "GET",
            &url,
            None,
            self.client
                .http
                .get(&url)
                .bearer_auth(self.client.api_key.expose_secret()),
        )
    }

    /// Update the current user (ts `update`, `PATCH /api/user`).
    pub fn update(&self, options: &UserUpdate) -> Result<ApiUser, HyperCliError> {
        let url = self.client.product_endpoint("api/user");
        self.client
            .account_write(self.client.http.patch(url).json(options))
    }

    /// Read the authoritative canonical USER profile through the Agents
    /// public profile API (`GET {agents}/users/profile`).
    pub fn get_profile(&self) -> Result<UserProfile, HyperCliError> {
        self.client.get_json("users/profile")
    }

    /// Write the canonical USER profile (`PATCH {agents}/users/profile`).
    /// Backend requires user-family write access; `None` clears it
    /// (storage stays canonical in `User.meta.profile`).
    pub fn update_profile(&self, profile: Option<&str>) -> Result<UserProfile, HyperCliError> {
        self.patch_profile(&UserProfilePatch {
            profile: Some(match profile {
                Some(text) => Nullable::Value(text.to_owned()),
                None => Nullable::Null,
            }),
            display_name: None,
        })
    }

    /// Update either or both canonical profile fields in one Agents request.
    pub fn patch_profile(&self, patch: &UserProfilePatch) -> Result<UserProfile, HyperCliError> {
        // Unlike legacy reads, writes must explicitly return the stored text.
        // Decode directly so duplicate receipt fields are rejected.
        #[derive(Deserialize)]
        struct ProfileReceipt {
            id: String,
            profile: String,
            // Require a JSON object; a plain Serde struct also accepts arrays.
            #[serde(flatten)]
            optional: ProfileDetails,
        }

        #[derive(Deserialize)]
        struct ProfileDetails {
            avatar_url: Option<String>,
            display_name: Option<String>,
        }

        let url = self.client.endpoint("users/profile");
        let receipt: ProfileReceipt = self
            .client
            .account_write(self.client.http.patch(url).json(patch))?;
        if receipt.id.is_empty() {
            return Err(HyperCliError::InvalidResponse("missing profile ID".into()));
        }
        Ok(UserProfile {
            id: receipt.id,
            profile: receipt.profile,
            avatar_url: receipt.optional.avatar_url,
            display_name: receipt.optional.display_name,
        })
    }

    /// Read the account-level profile image
    /// (`GET {agents}/users/profile-image`). Deployment-level image upload
    /// and delete live on [`HyperCliClient::upload_deployment_profile_image`].
    pub fn get_profile_image(&self) -> Result<UserProfileImage, HyperCliError> {
        self.client.get_json("users/profile-image")
    }

    /// Upload raw account image bytes. The server checks MIME type and size.
    pub fn upload_profile_image(
        &self,
        content: &[u8],
        content_type: &str,
    ) -> Result<UserProfileImage, HyperCliError> {
        let url = self.client.endpoint("users/profile-image");
        let result: UserProfileImage = self.client.account_write(
            self.client
                .http
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(content.to_vec()),
        )?;
        if result.id.is_empty()
            || result.avatar_url.as_deref().is_none_or(str::is_empty)
            || result.s3_key.as_deref().is_none_or(str::is_empty)
        {
            return Err(HyperCliError::InvalidResponse(
                "invalid uploaded profile image".into(),
            ));
        }
        Ok(result)
    }

    /// Remove the authenticated account's profile image.
    pub fn delete_profile_image(&self) -> Result<UserProfileImage, HyperCliError> {
        // Decode directly to reject duplicate fields. Flatten requires an object
        // (not a positional array), and each required unit field accepts only null.
        #[derive(Deserialize)]
        struct DeleteReceipt {
            id: String,
            #[serde(flatten)]
            _cleared: ClearedFields,
        }

        #[derive(Deserialize)]
        struct ClearedFields {
            #[serde(rename = "avatar_url")]
            _avatar_url: (),
            #[serde(rename = "s3_key")]
            _s3_key: (),
        }

        let url = self.client.endpoint("users/profile-image");
        let receipt: DeleteReceipt = self.client.account_write(self.client.http.delete(url))?;
        if receipt.id.is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "invalid cleared profile image".into(),
            ));
        }
        Ok(UserProfileImage {
            id: receipt.id,
            avatar_url: None,
            s3_key: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::Server;
    use secrecy::SecretString;
    use serde_json::json;
    use url::Url;

    #[test]
    fn get_parses_the_user_projection() {
        let mut server = Server::new();
        let user_mock = server
            .mock("GET", "/api/user")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "user_id": "user-1",
                    "email": "user@example.com",
                    "name": "Test User",
                    "is_active": true,
                    "created_at": "2026-01-01T00:00:00Z",
                    "email_verified": true
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap();

        let user = client.user().get().unwrap();
        assert_eq!(user.user_id, "user-1");
        assert_eq!(user.email.as_deref(), Some("user@example.com"));
        assert!(user.is_active);
        assert_eq!(user.email_verified, Some(true));
        user_mock.assert();
    }

    #[test]
    fn update_and_profile_surfaces_round_trip() {
        let mut server = Server::new();
        let update = server
            .mock("PATCH", "/api/user")
            .match_header("authorization", "Bearer test-credential")
            .match_body(mockito::Matcher::PartialJson(
                json!({"name": "New Name", "profile": null}),
            ))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({"user_id": "user-1", "name": "New Name", "is_active": true}).to_string(),
            )
            .expect(1)
            .create();
        let profile = server
            .mock("GET", "/agents/users/profile")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "user-1", "avatar_url": "https://img.example.test/u.png",
                    "profile": "# Markdown", "display_name": "Uma",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let patch_profile = server
            .mock("PATCH", "/agents/users/profile")
            .match_body(mockito::Matcher::Json(json!({"profile": "rewritten"})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "user-1", "profile": "rewritten"}).to_string())
            .expect(1)
            .create();
        let clear_profile = server
            .mock("PATCH", "/agents/users/profile")
            .match_body(mockito::Matcher::Json(json!({"profile": null})))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(json!({"id": "user-1", "profile": ""}).to_string())
            .expect(1)
            .create();
        let profile_image = server
            .mock("GET", "/agents/users/profile-image")
            .match_header("authorization", "Bearer test-credential")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "id": "user-1", "avatar_url": "https://img.example.test/u.png",
                    "s3_key": "accounts/user-1/avatar.png",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let client = HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse(&format!("{}/agents", server.url())).unwrap(),
                api_key: SecretString::from("test-credential"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap();
        let updated = client
            .user()
            .update(&crate::UserUpdate {
                name: Some("New Name".into()),
                profile: Some(crate::Nullable::Null),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.name.as_deref(), Some("New Name"));
        let read = client.user().get_profile().unwrap();
        assert_eq!(read.profile, "# Markdown");
        assert_eq!(read.display_name.as_deref(), Some("Uma"));
        let rewritten = client.user().update_profile(Some("rewritten")).unwrap();
        assert_eq!(rewritten.profile, "rewritten");
        let cleared = client.user().update_profile(None).unwrap();
        assert_eq!(cleared.profile, "");
        let image = client.user().get_profile_image().unwrap();
        assert_eq!(image.s3_key.as_deref(), Some("accounts/user-1/avatar.png"));
        update.assert();
        profile.assert();
        patch_profile.assert();
        clear_profile.assert();
        profile_image.assert();
    }
}
