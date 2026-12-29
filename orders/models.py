from django.db import models


class Order(models.Model):
    customer = models.ForeignKey("access.Customer", on_delete=models.CASCADE)
    reference = models.CharField(max_length=255, unique=True)
    title = models.CharField(max_length=255)
    researcher_name = models.CharField(max_length=255, blank=True)


class FileReference(models.Model):
    order = models.ForeignKey(Order, on_delete=models.CASCADE)
    reference = models.CharField(max_length=255, unique=True)
