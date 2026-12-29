from django.db import models


class Customer(models.Model):
    telegram_id = models.BigIntegerField(unique=True)
    display_name = models.CharField(max_length=255, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


class Configuration(models.Model):
    terms = models.TextField(blank=True)
    support_telegram = models.CharField(max_length=255, blank=True)
    support_email = models.EmailField(blank=True)


class OrderHistoryCursor(models.Model):
    token = models.CharField(max_length=64, unique=True)
    customer = models.ForeignKey(Customer, on_delete=models.CASCADE)
    created_at = models.DateTimeField()
    order_id = models.BigIntegerField()
