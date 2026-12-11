from django.urls import path, include
from rest_framework.routers import DefaultRouter

from rest_framework_simplejwt.views import TokenObtainPairView, TokenRefreshView
from .views import (RegisterView, FavoriteViewSet, UserProfileView,
                    ChangePasswordView, ChangeEmailView, ConfirmEmailChangeView, VerifyEmailView,
                    PasswordResetRequestView, PasswordResetConfirmView)

app_name = 'users'

router = DefaultRouter()
router.register(r'favorites', FavoriteViewSet, basename='favorites')

urlpatterns = [
    path('register/', RegisterView.as_view(), name='register'),
    path('token/', TokenObtainPairView.as_view(), name='token_obtain_pair'),
    path('token/refresh/', TokenRefreshView.as_view(), name='token_refresh'),

    path('verify-email/<uidb64>/<token>/', VerifyEmailView.as_view(), name='verify-email'),
    path('profile/', UserProfileView.as_view(), name='user-profile'),
    path('profile/change-password/', ChangePasswordView.as_view(), name='change-password'),
    path('profile/change-email/', ChangeEmailView.as_view(), name='change-email'),
    path('confirm-email-change/<int:uid>/<str:token>/', ConfirmEmailChangeView.as_view(), name='confirm-email-change'),
    path('password-reset/', PasswordResetRequestView.as_view(), name='password-reset-request'),
    path('password-reset/confirm/', PasswordResetConfirmView.as_view(), name='password-reset-confirm'),

    path('', include(router.urls)),
]
