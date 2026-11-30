"""Sandbox-only settings overlay. Not part of upstream tfrs.

Selected with DJANGO_SETTINGS_MODULE=tfrs.sandbox_settings. It replaces Keycloak
with api.mock_authentication, so anyone who can reach the app is authenticated.
Never deploy it with a Route that is reachable outside the sandbox.
"""
from tfrs.settings import *  # noqa: F401,F403

# Upstream decorates viewset methods with @never_cache, which Django 4.2 rejects
# (HTTP 500 on /api/notifications). Make it method-aware before views import it.
from django.utils.decorators import method_decorator  # noqa: E402
from django.views.decorators import cache as _django_cache  # noqa: E402

_orig_never_cache = _django_cache.never_cache
_django_cache.never_cache = lambda view: method_decorator(_orig_never_cache)(view)

# nose 1.3.7 imports `imp`, removed in Python 3.12. django_nose is only the test
# runner, so drop it from the sandbox (not needed at runtime).
INSTALLED_APPS = [a for a in INSTALLED_APPS if a != 'django_nose']  # noqa: F405
TEST_RUNNER = 'django.test.runner.DiscoverRunner'

LOGGING = {  # surface tracebacks for HTTP 500s in `oc logs`
    'version': 1,
    'disable_existing_loggers': False,
    'handlers': {'console': {'class': 'logging.StreamHandler'}},
    'loggers': {'django.request': {'handlers': ['console'], 'level': 'ERROR'}},
}

MOCK_AUTH_USERNAME = os.getenv('MOCK_AUTH_USERNAME', 'analyst')  # noqa: F405
REST_FRAMEWORK['DEFAULT_AUTHENTICATION_CLASSES'] = (  # noqa: F405
    'api.mock_authentication.MockUserAuthentication',)
