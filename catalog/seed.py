from django.db import transaction

INITIAL_DEGREES = [
    {"key": "clinical_subspecialty", "title": "دکتری فوق تخصصی بالینی", "position": 1},
    {"key": "clinical_specialty", "title": "دکتری تخصصی بالینی", "position": 2},
    {"key": "professional_doctorate", "title": "دکتری حرفه‌ای", "position": 3},
    {"key": "phd", "title": "PhD", "position": 4},
    {"key": "masters", "title": "کارشناسی ارشد", "position": 5},
]

INITIAL_OFFERINGS = [
    {
        "key": "thesis_proposal",
        "title": "نگارش پروپوزال پایان‌نامه",
        "position": 1,
    },
    {
        "key": "research_proposal",
        "title": "نگارش پروپوزال طرح تحقیقاتی",
        "position": 2,
    },
    {
        "key": "proposal_editing",
        "title": "ویرایش پروپوزال نوشته شده",
        "position": 3,
    },
    {
        "key": "thesis",
        "title": "نگارش پایان‌نامه",
        "position": 4,
    },
    {
        "key": "thesis_editing",
        "title": "ویرایش پایان‌نامه نوشته شده",
        "position": 5,
    },
    {
        "key": "paper",
        "title": "نگارش مقاله بر اساس پایان‌نامه یا طرح تحقیقاتی",
        "position": 6,
    },
]

INITIAL_RATES = [
    # Thesis proposal writing: one rate per Degree, Rush +150, 7 / 3 days.
    {
        "offering": "thesis_proposal",
        "degree": "clinical_subspecialty",
        "base_price": 1000,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    {
        "offering": "thesis_proposal",
        "degree": "clinical_specialty",
        "base_price": 900,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    {
        "offering": "thesis_proposal",
        "degree": "professional_doctorate",
        "base_price": 800,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    {
        "offering": "thesis_proposal",
        "degree": "phd",
        "base_price": 800,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    {
        "offering": "thesis_proposal",
        "degree": "masters",
        "base_price": 700,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    # Offerings without Degree.
    {
        "offering": "research_proposal",
        "degree": None,
        "base_price": 800,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    {
        "offering": "proposal_editing",
        "degree": None,
        "base_price": 800,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    # Thesis writing: one rate per Degree, Rush +800, 21 / 7 days.
    {
        "offering": "thesis",
        "degree": "clinical_subspecialty",
        "base_price": 3250,
        "rush_surcharge": 800,
        "standard_days": 21,
        "rush_days": 7,
    },
    {
        "offering": "thesis",
        "degree": "clinical_specialty",
        "base_price": 3000,
        "rush_surcharge": 800,
        "standard_days": 21,
        "rush_days": 7,
    },
    {
        "offering": "thesis",
        "degree": "professional_doctorate",
        "base_price": 2800,
        "rush_surcharge": 800,
        "standard_days": 21,
        "rush_days": 7,
    },
    {
        "offering": "thesis",
        "degree": "phd",
        "base_price": 2800,
        "rush_surcharge": 800,
        "standard_days": 21,
        "rush_days": 7,
    },
    {
        "offering": "thesis",
        "degree": "masters",
        "base_price": 2500,
        "rush_surcharge": 800,
        "standard_days": 21,
        "rush_days": 7,
    },
    {
        "offering": "thesis_editing",
        "degree": None,
        "base_price": 800,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
    {
        "offering": "paper",
        "degree": None,
        "base_price": 800,
        "rush_surcharge": 150,
        "standard_days": 7,
        "rush_days": 3,
    },
]


def seed_catalog(apps=None):
    if apps is None:
        from django.apps import apps as global_apps

        apps = global_apps
    Offering = apps.get_model("catalog", "Offering")
    Degree = apps.get_model("catalog", "Degree")
    Rate = apps.get_model("catalog", "Rate")
    created_rates = 0
    with transaction.atomic():
        offerings = {}
        for item in INITIAL_OFFERINGS:
            offering, _ = Offering.objects.get_or_create(
                key=item["key"],
                defaults={
                    "title": item["title"],
                    "position": item["position"],
                },
            )
            offerings[item["key"]] = offering
        degrees = {}
        for item in INITIAL_DEGREES:
            degree, _ = Degree.objects.get_or_create(
                key=item["key"],
                defaults={
                    "title": item["title"],
                    "position": item["position"],
                },
            )
            degrees[item["key"]] = degree
        for item in INITIAL_RATES:
            _, created = Rate.objects.get_or_create(
                offering=offerings[item["offering"]],
                degree=(
                    degrees[item["degree"]]
                    if item["degree"] is not None
                    else None
                ),
                defaults={
                    "base_price": item["base_price"],
                    "rush_surcharge": item["rush_surcharge"],
                    "standard_days": item["standard_days"],
                    "rush_days": item["rush_days"],
                    "version": 1,
                },
            )
            created_rates += int(created)
    return created_rates
