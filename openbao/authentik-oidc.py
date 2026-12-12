# Run inside Authentik's `ak shell` (just openbao oidc-client): creates or updates the
# "openbao" OAuth2 provider and application, copying flows, signing key and scope
# mappings from the forgejo provider. Prints one line "OIDC <client_id> <client_secret>"
# for the recipe to pipe into OpenBao; nothing else should read it.
from authentik.core.models import Application
from authentik.providers.oauth2.models import OAuth2Provider, RedirectURI, RedirectURIMatchingMode

template = Application.objects.get(slug="forgejo").get_provider()
redirects = [
    RedirectURI(RedirectURIMatchingMode.STRICT, "https://bao.vaderrp.com:8200/ui/vault/auth/oidc/oidc/callback"),
    RedirectURI(RedirectURIMatchingMode.STRICT, "http://localhost:8250/oidc/callback"),
]
provider, _ = OAuth2Provider.objects.get_or_create(
    name="openbao",
    defaults={
        "authorization_flow": template.authorization_flow,
        "invalidation_flow": template.invalidation_flow,
        "client_type": "confidential",
    },
)
provider.authorization_flow = template.authorization_flow
provider.invalidation_flow = template.invalidation_flow
provider.signing_key = template.signing_key
provider.client_type = "confidential"
provider.redirect_uris = redirects
provider.sub_mode = template.sub_mode
# Empty when a provider is made in code, and Authentik then refuses every authorize request.
# OpenBao's CLI and UI logins both use the authorization code flow and nothing else.
provider.grant_types = ["authorization_code"]
provider.save()
provider.property_mappings.set(template.property_mappings.all())
app, _ = Application.objects.get_or_create(slug="openbao", defaults={"name": "OpenBao", "provider": provider})
app.name = "OpenBao"
app.provider = provider
app.meta_launch_url = "https://bao.vaderrp.com:8200/ui/"
app.save()
print("OIDC", provider.client_id, provider.client_secret)
