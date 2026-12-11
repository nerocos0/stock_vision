from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

from django.contrib.auth.models import User
from django.contrib.auth.tokens import default_token_generator
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode
from rest_framework import status
from rest_framework.test import APITestCase


class PasswordResetTests(APITestCase):
    def setUp(self):
        self.user = User.objects.create_user(
            username='resetuser',
            password='oldpass123',
            email='reset@example.com',
        )
        self.request_url = '/api/auth/password-reset/'
        self.confirm_url = '/api/auth/password-reset/confirm/'

    @patch('users.views.send_password_reset_email_task.delay')
    def test_request_sends_absolute_page_url(self, mock_task):
        response = self.client.post(
            self.request_url,
            {'email': self.user.email},
            format='json',
        )

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        mock_task.assert_called_once()

        email, reset_url = mock_task.call_args[0]
        self.assertEqual(email, self.user.email)

        parsed = urlparse(reset_url)
        self.assertEqual(parsed.scheme, 'http')
        self.assertEqual(parsed.netloc, 'testserver')
        self.assertEqual(parsed.path, '/reset-password/')

        query = parse_qs(parsed.query)
        self.assertTrue(query.get('uid'))
        self.assertTrue(query.get('token'))

    def test_confirm_changes_password(self):
        uid = urlsafe_base64_encode(force_bytes(self.user.pk))
        token = default_token_generator.make_token(self.user)

        response = self.client.post(
            self.confirm_url,
            {
                'uid': uid,
                'token': token,
                'new_password': 'newpass456',
                'new_password2': 'newpass456',
            },
            format='json',
        )

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password('newpass456'))

    def test_confirm_with_invalid_token_does_not_change_password(self):
        uid = urlsafe_base64_encode(force_bytes(self.user.pk))

        response = self.client.post(
            self.confirm_url,
            {
                'uid': uid,
                'token': 'invalid-token',
                'new_password': 'newpass456',
                'new_password2': 'newpass456',
            },
            format='json',
        )

        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password('oldpass123'))
