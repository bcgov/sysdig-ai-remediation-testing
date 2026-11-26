"""Sandbox-only authentication that replaces Keycloak.

Enabled only when MOCK_AUTH_ENABLED=true. It must never be set outside the
internal remediation sandbox: any caller is authenticated as a fixture user.
"""
from rest_framework import authentication, exceptions

from api.models.User import User


class MockUserAuthentication(authentication.BaseAuthentication):
    def authenticate(self, request):
        from django.conf import settings

        username = request.META.get('HTTP_X_MOCK_USER') or settings.MOCK_AUTH_USERNAME
        try:
            return User.objects.get(username=username), None
        except User.DoesNotExist:
            raise exceptions.AuthenticationFailed(
                'Mock user {} does not exist'.format(username))
