from django.db import models


class Customer(models.Model):
    telegram_id = models.BigIntegerField(unique=True)
    display_name = models.CharField(max_length=255, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
