# Copyright (c) 2026, rabiul737@gmail.com and contributors
# For license information, please see license.txt

"""The demo restaurant's catalogue: item groups, ingredients, menu, recipes.

Pure data, and deliberately **free of any `frappe` import** — the image fetcher in
`rms/setup/demo_images.py` runs on the host, outside the bench container, and imports this
module to know what to download. Adding a `frappe` import here breaks that.

Prices and valuations are in BDT, the demo company's currency. Valuations are **wholesale**
— what a restaurant pays its supplier, not the retail shelf price — and portions are per
plated serving, so the food cost percentage the recipe controller derives spans roughly
18-40%, averaging ~32%.

The spread is the point, not the average: breads and dal sit near 18%, the beef and mutton
dishes near 40%, exactly as they do on a real menu. Getting this wrong is not cosmetic —
BG-03 exists for food-cost variance reporting, and a catalogue costed at retail prices puts
every dish above 60% and makes the whole report read like a system fault. Re-check with:

	python3 -c "from rms.setup.demo_menu import MENU, RAW_MATERIALS; \\
	r={c:v for c,_,_,v in RAW_MATERIALS}; \\
	print(sorted((sum(q*(1+w/100)*r[i] for i,q,w in m['recipe'])/m['rate']*100, m['name']) for m in MENU))"

Ingredient UOMs are `Gram` and `Millilitre` almost everywhere. `Nos` is flagged
"Must be Whole Number" in ERPNext, so any recipe row that carries wastage — which yields a
fraction — must not use it. The few `Nos` ingredients here are whole-unit items (an egg, a
can, a bottle) and all carry zero wastage.
"""

#: Menu categories, in the order the POS should show them. Also the routing key the KDS
#: stations match on, which is why they are coarse: one group must belong to one station.
ITEM_GROUPS = [
	"Appetizers",
	"Soups & Salads",
	"Biryani & Rice",
	"Curries",
	"Kebabs & Grills",
	"Breads",
	"Desserts",
	"Beverages",
]

#: Item Group that holds ingredients. Non-sellable, so it never reaches the POS grid.
RAW_GROUP = "Kitchen Raw Material"

#: (station_name, [item_group, ...], is_default).
#:
#: `RMS KDS Station` routes **by item group only** — see `get_station_routing` — with one
#: `is_default` station per outlet catching whatever is unmatched. A station therefore
#: cannot own half a category, and a category cannot be split across two stations; the
#: grouping in :data:`ITEM_GROUPS` is shaped around that limit rather than around how a real
#: kitchen divides its sections. Exactly one row here may carry `is_default`, or
#: `validate_single_fallback` throws on the second one.
STATIONS = [
	("Kitchen", ["Appetizers", "Soups & Salads", "Curries", "Desserts"], True),
	("Grill", ["Kebabs & Grills"], False),
	("Tandoor", ["Breads"], False),
	("Biryani", ["Biryani & Rice"], False),
	("Bar", ["Beverages"], False),
]

#: (item_code, item_name, uom, valuation_rate) — rate is per single UOM, not per kg/litre.
RAW_MATERIALS = [
	("RM-RICE-BASMATI", "Basmati Rice", "Gram", 0.18),
	("RM-RICE-CHINIGURA", "Chinigura Rice", "Gram", 0.16),
	("RM-CHICKEN", "Chicken (Broiler)", "Gram", 0.22),
	("RM-MUTTON", "Mutton", "Gram", 0.78),
	("RM-BEEF", "Beef", "Gram", 0.55),
	("RM-FISH-RUI", "Rui Fish", "Gram", 0.34),
	("RM-PRAWN", "Prawn", "Gram", 0.68),
	("RM-EGG", "Egg", "Nos", 12.00),
	("RM-ONION", "Onion", "Gram", 0.075),
	("RM-GARLIC", "Garlic", "Gram", 0.22),
	("RM-GINGER", "Ginger", "Gram", 0.26),
	("RM-TOMATO", "Tomato", "Gram", 0.06),
	("RM-POTATO", "Potato", "Gram", 0.045),
	("RM-MIXVEG", "Mixed Vegetables", "Gram", 0.07),
	("RM-LETTUCE", "Lettuce", "Gram", 0.20),
	("RM-CUCUMBER", "Cucumber", "Gram", 0.06),
	("RM-CARROT", "Carrot", "Gram", 0.08),
	("RM-SWEETCORN", "Sweet Corn", "Gram", 0.22),
	("RM-GREENCHILI", "Green Chili", "Gram", 0.18),
	("RM-CORIANDER-LEAF", "Coriander Leaf", "Gram", 0.15),
	("RM-MINT", "Mint Leaf", "Gram", 0.20),
	("RM-LEMON", "Lemon", "Nos", 8.00),
	("RM-YOGURT", "Yogurt", "Gram", 0.14),
	("RM-MILK", "Milk", "Millilitre", 0.09),
	("RM-CREAM", "Cream", "Millilitre", 0.35),
	("RM-BUTTER", "Butter", "Gram", 0.85),
	("RM-GHEE", "Ghee", "Gram", 0.95),
	("RM-CHEESE", "Cheese", "Gram", 0.90),
	("RM-CHHANA", "Chhana (Curd Cheese)", "Gram", 0.42),
	("RM-OIL-SOYBEAN", "Soybean Oil", "Millilitre", 0.17),
	("RM-OIL-MUSTARD", "Mustard Oil", "Millilitre", 0.28),
	("RM-FLOUR-ATTA", "Wheat Flour (Atta)", "Gram", 0.06),
	("RM-FLOUR-MAIDA", "All Purpose Flour", "Gram", 0.07),
	("RM-SEMOLINA", "Semolina", "Gram", 0.09),
	("RM-CORNFLOUR", "Corn Flour", "Gram", 0.12),
	("RM-BREADCRUMB", "Bread Crumb", "Gram", 0.12),
	("RM-LENTIL-MASOOR", "Masoor Dal", "Gram", 0.13),
	("RM-SUGAR", "Sugar", "Gram", 0.13),
	("RM-SALT", "Salt", "Gram", 0.04),
	("RM-BLACK-SALT", "Black Salt", "Gram", 0.20),
	("RM-MUSTARD-PASTE", "Mustard Paste", "Gram", 0.30),
	("RM-TAMARIND", "Tamarind Pulp", "Gram", 0.45),
	("RM-CUMIN", "Cumin Powder", "Gram", 0.55),
	("RM-CORIANDER-PWD", "Coriander Powder", "Gram", 0.35),
	("RM-TURMERIC", "Turmeric Powder", "Gram", 0.30),
	("RM-CHILI-PWD", "Chili Powder", "Gram", 0.45),
	("RM-GARAM-MASALA", "Garam Masala", "Gram", 1.40),
	("RM-CARDAMOM", "Cardamom", "Gram", 3.2),
	("RM-CINNAMON", "Cinnamon", "Gram", 1.80),
	("RM-SAFFRON", "Saffron", "Gram", 38.0),
	("RM-TEA", "Tea Leaf", "Gram", 0.65),
	("RM-COFFEE", "Coffee Powder", "Gram", 1.60),
	("RM-MANGO-PULP", "Mango Pulp", "Millilitre", 0.30),
	("RM-ICECREAM", "Ice Cream Base", "Millilitre", 0.40),
	("RM-CHICKEN-STOCK", "Chicken Stock", "Millilitre", 0.06),
	("RM-SODA", "Soda Water", "Millilitre", 0.05),
	("RM-SOFTDRINK", "Soft Drink Can 250ml", "Nos", 22.0),
	("RM-WATER", "Mineral Water 500ml", "Nos", 9.0),
]

#: Each menu row is a dict:
#:   code/name/group/rate  — the sellable Item and its Standard Selling price
#:   course                — RMS Order Item.course, so the KDS can fire by course
#:   image                 — Wikimedia Commons search term, used by demo_images.py
#:   recipe                — [(raw_material_code, qty, wastage_percentage), ...]
MENU = [
	# ------------------------------------------------------------- Appetizers ---
	{
		"code": "MENU-APP-SAMOSA",
		"name": "Chicken Samosa (2 pcs)",
		"group": "Appetizers",
		"rate": 70,
		"course": "Appetizer",
		"image": "Samosa",
		"recipe": [
			("RM-FLOUR-MAIDA", 70, 5),
			("RM-CHICKEN", 45, 8),
			("RM-ONION", 25, 12),
			("RM-OIL-SOYBEAN", 25, 0),
			("RM-GARAM-MASALA", 1.5, 0),
		],
	},
	{
		"code": "MENU-APP-PAKORA",
		"name": "Vegetable Pakora",
		"group": "Appetizers",
		"rate": 50,
		"course": "Appetizer",
		"image": "Pakora",
		"recipe": [
			("RM-MIXVEG", 90, 12),
			("RM-FLOUR-MAIDA", 45, 5),
			("RM-ONION", 30, 12),
			("RM-OIL-SOYBEAN", 30, 0),
			("RM-CHILI-PWD", 1.5, 0),
		],
	},
	{
		"code": "MENU-APP-FUCHKA",
		"name": "Fuchka (6 pcs)",
		"group": "Appetizers",
		"rate": 90,
		"course": "Appetizer",
		"image": "Fuchka",
		"recipe": [
			("RM-FLOUR-MAIDA", 60, 5),
			("RM-POTATO", 120, 15),
			("RM-LENTIL-MASOOR", 30, 5),
			("RM-TAMARIND", 20, 5),
			("RM-CORIANDER-LEAF", 8, 10),
			("RM-GREENCHILI", 5, 10),
		],
	},
	{
		"code": "MENU-APP-WINGS",
		"name": "Chicken Wings (6 pcs)",
		"group": "Appetizers",
		"rate": 260,
		"course": "Appetizer",
		"image": "Chicken wings",
		"recipe": [
			("RM-CHICKEN", 260, 10),
			("RM-YOGURT", 40, 5),
			("RM-CHILI-PWD", 4, 0),
			("RM-GARLIC", 10, 10),
			("RM-OIL-SOYBEAN", 20, 0),
		],
	},
	{
		"code": "MENU-APP-CHAAP",
		"name": "Beef Chaap",
		"group": "Appetizers",
		"rate": 280,
		"course": "Appetizer",
		"image": "Beef chaap",
		"recipe": [
			("RM-BEEF", 140, 12),
			("RM-ONION", 40, 12),
			("RM-GINGER", 10, 10),
			("RM-GARAM-MASALA", 3, 0),
			("RM-OIL-MUSTARD", 20, 0),
		],
	},
	{
		"code": "MENU-APP-TEMPURA",
		"name": "Prawn Tempura",
		"group": "Appetizers",
		"rate": 360,
		"course": "Appetizer",
		"image": "Tempura",
		"recipe": [
			("RM-PRAWN", 130, 15),
			("RM-FLOUR-MAIDA", 50, 5),
			("RM-CORNFLOUR", 20, 5),
			("RM-EGG", 1, 0),
			("RM-OIL-SOYBEAN", 40, 0),
		],
	},
	{
		"code": "MENU-APP-CUTLET",
		"name": "Chicken Cutlet",
		"group": "Appetizers",
		"rate": 140,
		"course": "Appetizer",
		"image": "Chicken cutlet",
		"recipe": [
			("RM-CHICKEN", 90, 10),
			("RM-POTATO", 60, 15),
			("RM-BREADCRUMB", 35, 5),
			("RM-EGG", 1, 0),
			("RM-OIL-SOYBEAN", 30, 0),
		],
	},
	# --------------------------------------------------------- Soups & Salads ---
	{
		"code": "MENU-SOUP-THAI",
		"name": "Thai Clear Soup",
		"group": "Soups & Salads",
		"rate": 180,
		"course": "Appetizer",
		"image": "Tom yum soup",
		"recipe": [
			("RM-CHICKEN-STOCK", 280, 5),
			("RM-CHICKEN", 60, 10),
			("RM-MIXVEG", 60, 12),
			("RM-LEMON", 1, 0),
			("RM-CORNFLOUR", 10, 0),
		],
	},
	{
		"code": "MENU-SOUP-CORN",
		"name": "Chicken Corn Soup",
		"group": "Soups & Salads",
		"rate": 170,
		"course": "Appetizer",
		"image": "Corn soup",
		"recipe": [
			("RM-CHICKEN-STOCK", 260, 5),
			("RM-SWEETCORN", 80, 8),
			("RM-CHICKEN", 50, 10),
			("RM-CORNFLOUR", 15, 0),
			("RM-EGG", 1, 0),
		],
	},
	{
		"code": "MENU-SALAD-GARDEN",
		"name": "Garden Salad",
		"group": "Soups & Salads",
		"rate": 140,
		"course": "Appetizer",
		"image": "Garden salad",
		"recipe": [
			("RM-LETTUCE", 80, 18),
			("RM-CUCUMBER", 70, 12),
			("RM-TOMATO", 70, 12),
			("RM-CARROT", 40, 15),
			("RM-LEMON", 1, 0),
		],
	},
	{
		"code": "MENU-SALAD-RUSSIAN",
		"name": "Russian Salad",
		"group": "Soups & Salads",
		"rate": 160,
		"course": "Appetizer",
		"image": "Russian salad",
		"recipe": [
			("RM-POTATO", 90, 15),
			("RM-CARROT", 60, 15),
			("RM-MIXVEG", 60, 12),
			("RM-CREAM", 40, 5),
			("RM-EGG", 1, 0),
		],
	},
	# --------------------------------------------------------- Biryani & Rice ---
	{
		"code": "MENU-BIR-KACCHI",
		"name": "Kacchi Biryani (Mutton)",
		"group": "Biryani & Rice",
		"rate": 520,
		"course": "Main Course",
		"image": "Kacchi Biryani",
		"recipe": [
			("RM-MUTTON", 140, 12),
			("RM-RICE-CHINIGURA", 160, 5),
			("RM-YOGURT", 60, 5),
			("RM-GHEE", 25, 0),
			("RM-ONION", 60, 12),
			("RM-CARDAMOM", 2, 0),
			("RM-SAFFRON", 0.05, 0),
			("RM-POTATO", 60, 15),
		],
	},
	{
		"code": "MENU-BIR-CHICKEN",
		"name": "Chicken Biryani",
		"group": "Biryani & Rice",
		"rate": 320,
		"course": "Main Course",
		"image": "Chicken biryani",
		"recipe": [
			("RM-CHICKEN", 190, 10),
			("RM-RICE-BASMATI", 180, 5),
			("RM-YOGURT", 50, 5),
			("RM-GHEE", 18, 0),
			("RM-ONION", 55, 12),
			("RM-GARAM-MASALA", 4, 0),
			("RM-POTATO", 70, 15),
		],
	},
	{
		"code": "MENU-BIR-TEHARI",
		"name": "Beef Tehari",
		"group": "Biryani & Rice",
		"rate": 340,
		"course": "Main Course",
		"image": "Tehari",
		"recipe": [
			("RM-BEEF", 140, 12),
			("RM-RICE-CHINIGURA", 170, 5),
			("RM-OIL-MUSTARD", 30, 0),
			("RM-ONION", 55, 12),
			("RM-GINGER", 12, 10),
			("RM-GARAM-MASALA", 4, 0),
		],
	},
	{
		"code": "MENU-BIR-POLAO",
		"name": "Morog Polao",
		"group": "Biryani & Rice",
		"rate": 340,
		"course": "Main Course",
		"image": "Morog Polao",
		"recipe": [
			("RM-CHICKEN", 200, 10),
			("RM-RICE-CHINIGURA", 175, 5),
			("RM-GHEE", 25, 0),
			("RM-MILK", 50, 0),
			("RM-ONION", 50, 12),
			("RM-CARDAMOM", 2, 0),
		],
	},
	{
		"code": "MENU-RICE-PLAIN",
		"name": "Plain Rice",
		"group": "Biryani & Rice",
		"rate": 70,
		"course": "Main Course",
		"image": "Cooked rice",
		"recipe": [
			("RM-RICE-BASMATI", 120, 4),
			("RM-SALT", 3, 0),
		],
	},
	{
		"code": "MENU-RICE-FRIED",
		"name": "Vegetable Fried Rice",
		"group": "Biryani & Rice",
		"rate": 180,
		"course": "Main Course",
		"image": "Fried rice",
		"recipe": [
			("RM-RICE-BASMATI", 160, 4),
			("RM-MIXVEG", 80, 12),
			("RM-EGG", 1, 0),
			("RM-OIL-SOYBEAN", 25, 0),
			("RM-GREENCHILI", 5, 10),
		],
	},
	{
		"code": "MENU-RICE-KHICHURI",
		"name": "Bhuna Khichuri",
		"group": "Biryani & Rice",
		"rate": 220,
		"course": "Main Course",
		"image": "Khichdi",
		"recipe": [
			("RM-RICE-CHINIGURA", 140, 5),
			("RM-LENTIL-MASOOR", 70, 5),
			("RM-GHEE", 20, 0),
			("RM-ONION", 45, 12),
			("RM-TURMERIC", 3, 0),
		],
	},
	# ------------------------------------------------------------------ Curries ---
	{
		"code": "MENU-CUR-BEEF-BHUNA",
		"name": "Beef Bhuna",
		"group": "Curries",
		"rate": 340,
		"course": "Main Course",
		"image": "Beef bhuna",
		"recipe": [
			("RM-BEEF", 165, 12),
			("RM-ONION", 70, 12),
			("RM-OIL-MUSTARD", 30, 0),
			("RM-GINGER", 12, 10),
			("RM-GARLIC", 12, 10),
			("RM-GARAM-MASALA", 4, 0),
		],
	},
	{
		"code": "MENU-CUR-REZALA",
		"name": "Chicken Rezala",
		"group": "Curries",
		"rate": 300,
		"course": "Main Course",
		"image": "Chicken korma",
		"recipe": [
			("RM-CHICKEN", 240, 10),
			("RM-YOGURT", 80, 5),
			("RM-CREAM", 30, 5),
			("RM-ONION", 50, 12),
			("RM-CARDAMOM", 2, 0),
			("RM-GHEE", 15, 0),
		],
	},
	{
		"code": "MENU-CUR-ROGANJOSH",
		"name": "Mutton Rogan Josh",
		"group": "Curries",
		"rate": 480,
		"course": "Main Course",
		"image": "Rogan josh",
		"recipe": [
			("RM-MUTTON", 165, 12),
			("RM-YOGURT", 70, 5),
			("RM-ONION", 65, 12),
			("RM-CHILI-PWD", 5, 0),
			("RM-CINNAMON", 2, 0),
			("RM-GHEE", 20, 0),
		],
	},
	{
		"code": "MENU-CUR-BUTTER-CHK",
		"name": "Butter Chicken",
		"group": "Curries",
		"rate": 340,
		"course": "Main Course",
		"image": "Butter chicken",
		"recipe": [
			("RM-CHICKEN", 230, 10),
			("RM-TOMATO", 120, 12),
			("RM-BUTTER", 35, 0),
			("RM-CREAM", 45, 5),
			("RM-GARAM-MASALA", 4, 0),
		],
	},
	{
		"code": "MENU-CUR-FISH",
		"name": "Rui Fish Curry",
		"group": "Curries",
		"rate": 280,
		"course": "Main Course",
		"image": "Rohu curry",
		"recipe": [
			("RM-FISH-RUI", 180, 15),
			("RM-ONION", 55, 12),
			("RM-OIL-MUSTARD", 30, 0),
			("RM-TURMERIC", 4, 0),
			("RM-GREENCHILI", 8, 10),
		],
	},
	{
		"code": "MENU-CUR-CHINGRI",
		"name": "Chingri Malai Curry",
		"group": "Curries",
		"rate": 480,
		"course": "Main Course",
		"image": "Chingri malai curry",
		"recipe": [
			("RM-PRAWN", 150, 15),
			("RM-CREAM", 70, 5),
			("RM-ONION", 45, 12),
			("RM-GHEE", 20, 0),
			("RM-CARDAMOM", 1.5, 0),
		],
	},
	{
		"code": "MENU-CUR-DAL",
		"name": "Dal Fry",
		"group": "Curries",
		"rate": 120,
		"course": "Main Course",
		"image": "Dal makhani",
		"recipe": [
			("RM-LENTIL-MASOOR", 90, 5),
			("RM-ONION", 35, 12),
			("RM-GARLIC", 10, 10),
			("RM-OIL-SOYBEAN", 18, 0),
			("RM-CUMIN", 2, 0),
		],
	},
	{
		"code": "MENU-CUR-MIXVEG",
		"name": "Mixed Vegetable Curry",
		"group": "Curries",
		"rate": 140,
		"course": "Main Course",
		"image": "Mixed vegetable curry",
		"recipe": [
			("RM-MIXVEG", 180, 12),
			("RM-POTATO", 70, 15),
			("RM-ONION", 35, 12),
			("RM-OIL-SOYBEAN", 20, 0),
			("RM-TURMERIC", 3, 0),
		],
	},
	# ----------------------------------------------------------- Kebabs & Grills ---
	{
		"code": "MENU-KEB-TIKKA",
		"name": "Chicken Tikka",
		"group": "Kebabs & Grills",
		"rate": 260,
		"course": "Main Course",
		"image": "Chicken tikka",
		"recipe": [
			("RM-CHICKEN", 230, 10),
			("RM-YOGURT", 55, 5),
			("RM-CHILI-PWD", 4, 0),
			("RM-GINGER", 10, 10),
			("RM-OIL-SOYBEAN", 15, 0),
		],
	},
	{
		"code": "MENU-KEB-SEEKH",
		"name": "Beef Seekh Kebab",
		"group": "Kebabs & Grills",
		"rate": 320,
		"course": "Main Course",
		"image": "Seekh kebab",
		"recipe": [
			("RM-BEEF", 155, 12),
			("RM-ONION", 45, 12),
			("RM-GARAM-MASALA", 4, 0),
			("RM-GREENCHILI", 6, 10),
			("RM-OIL-SOYBEAN", 15, 0),
		],
	},
	{
		"code": "MENU-KEB-SHAMI",
		"name": "Mutton Shami Kebab",
		"group": "Kebabs & Grills",
		"rate": 290,
		"course": "Main Course",
		"image": "Shami kabab",
		"recipe": [
			("RM-MUTTON", 95, 12),
			("RM-LENTIL-MASOOR", 45, 5),
			("RM-ONION", 35, 12),
			("RM-EGG", 1, 0),
			("RM-OIL-SOYBEAN", 25, 0),
		],
	},
	{
		"code": "MENU-KEB-TANDOORI",
		"name": "Tandoori Chicken (Half)",
		"group": "Kebabs & Grills",
		"rate": 420,
		"course": "Main Course",
		"image": "Tandoori chicken",
		"recipe": [
			("RM-CHICKEN", 380, 12),
			("RM-YOGURT", 80, 5),
			("RM-CHILI-PWD", 6, 0),
			("RM-LEMON", 1, 0),
			("RM-GARAM-MASALA", 4, 0),
		],
	},
	{
		"code": "MENU-KEB-GRILLFISH",
		"name": "Grilled Rui Fish",
		"group": "Kebabs & Grills",
		"rate": 340,
		"course": "Main Course",
		"image": "Grilled fish",
		"recipe": [
			("RM-FISH-RUI", 220, 15),
			("RM-MUSTARD-PASTE", 25, 5),
			("RM-OIL-MUSTARD", 25, 0),
			("RM-LEMON", 1, 0),
			("RM-GREENCHILI", 6, 10),
		],
	},
	{
		"code": "MENU-KEB-RESHMI",
		"name": "Chicken Reshmi Kebab",
		"group": "Kebabs & Grills",
		"rate": 280,
		"course": "Main Course",
		"image": "Reshmi kebab",
		"recipe": [
			("RM-CHICKEN", 180, 10),
			("RM-CREAM", 45, 5),
			("RM-CHEESE", 25, 5),
			("RM-YOGURT", 40, 5),
			("RM-CARDAMOM", 1.5, 0),
		],
	},
	# ------------------------------------------------------------------- Breads ---
	{
		"code": "MENU-BRD-NAAN",
		"name": "Plain Naan",
		"group": "Breads",
		"rate": 40,
		"course": "Main Course",
		"image": "Naan",
		"recipe": [
			("RM-FLOUR-MAIDA", 110, 5),
			("RM-MILK", 35, 0),
			("RM-SUGAR", 5, 0),
			("RM-SALT", 2, 0),
		],
	},
	{
		"code": "MENU-BRD-BUTTER-NAAN",
		"name": "Butter Naan",
		"group": "Breads",
		"rate": 60,
		"course": "Main Course",
		"image": "Butter naan",
		"recipe": [
			("RM-FLOUR-MAIDA", 110, 5),
			("RM-BUTTER", 12, 0),
			("RM-MILK", 35, 0),
			("RM-SALT", 2, 0),
		],
	},
	{
		"code": "MENU-BRD-GARLIC-NAAN",
		"name": "Garlic Naan",
		"group": "Breads",
		"rate": 70,
		"course": "Main Course",
		"image": "Naan bread",
		"recipe": [
			("RM-FLOUR-MAIDA", 110, 5),
			("RM-GARLIC", 14, 10),
			("RM-BUTTER", 15, 0),
			("RM-CORIANDER-LEAF", 5, 10),
		],
	},
	{
		"code": "MENU-BRD-ROTI",
		"name": "Tandoori Roti",
		"group": "Breads",
		"rate": 30,
		"course": "Main Course",
		"image": "Tandoori roti",
		"recipe": [
			("RM-FLOUR-ATTA", 100, 5),
			("RM-SALT", 2, 0),
		],
	},
	{
		"code": "MENU-BRD-PARATHA",
		"name": "Paratha",
		"group": "Breads",
		"rate": 35,
		"course": "Main Course",
		"image": "Paratha",
		"recipe": [
			("RM-FLOUR-ATTA", 95, 5),
			("RM-OIL-SOYBEAN", 18, 0),
			("RM-SALT", 2, 0),
		],
	},
	{
		"code": "MENU-BRD-LUCHI",
		"name": "Luchi (4 pcs)",
		"group": "Breads",
		"rate": 30,
		"course": "Main Course",
		"image": "Luchi",
		"recipe": [
			("RM-FLOUR-MAIDA", 90, 5),
			("RM-OIL-SOYBEAN", 25, 0),
			("RM-SALT", 2, 0),
		],
	},
	# ----------------------------------------------------------------- Desserts ---
	{
		"code": "MENU-DES-ROSHOGOLLA",
		"name": "Roshogolla (2 pcs)",
		"group": "Desserts",
		"rate": 110,
		"course": "Dessert",
		"image": "Rasgulla",
		"recipe": [
			("RM-CHHANA", 60, 6),
			("RM-SUGAR", 55, 0),
			("RM-SEMOLINA", 10, 0),
		],
	},
	{
		"code": "MENU-DES-MISHTI-DOI",
		"name": "Mishti Doi",
		"group": "Desserts",
		"rate": 110,
		"course": "Dessert",
		"image": "Mishti Doi",
		"recipe": [
			("RM-MILK", 200, 3),
			("RM-YOGURT", 40, 5),
			("RM-SUGAR", 55, 0),
		],
	},
	{
		"code": "MENU-DES-FIRNI",
		"name": "Firni",
		"group": "Desserts",
		"rate": 100,
		"course": "Dessert",
		"image": "Phirni",
		"recipe": [
			("RM-MILK", 220, 3),
			("RM-RICE-CHINIGURA", 30, 4),
			("RM-SUGAR", 45, 0),
			("RM-CARDAMOM", 1, 0),
		],
	},
	{
		"code": "MENU-DES-GULAB",
		"name": "Gulab Jamun (2 pcs)",
		"group": "Desserts",
		"rate": 90,
		"course": "Dessert",
		"image": "Gulab jamun",
		"recipe": [
			("RM-MILK", 70, 3),
			("RM-FLOUR-MAIDA", 35, 5),
			("RM-SUGAR", 55, 0),
			("RM-GHEE", 15, 0),
		],
	},
	{
		"code": "MENU-DES-ICECREAM",
		"name": "Vanilla Ice Cream",
		"group": "Desserts",
		"rate": 130,
		"course": "Dessert",
		"image": "Ice cream scoop bowl",
		"recipe": [
			("RM-ICECREAM", 90, 4),
			("RM-CREAM", 25, 5),
		],
	},
	# ---------------------------------------------------------------- Beverages ---
	{
		"code": "MENU-BEV-BORHANI",
		"name": "Borhani",
		"group": "Beverages",
		"rate": 80,
		"course": "Beverage",
		"image": "Borhani",
		"recipe": [
			("RM-YOGURT", 150, 4),
			("RM-MINT", 8, 12),
			("RM-BLACK-SALT", 3, 0),
			("RM-GREENCHILI", 3, 10),
		],
	},
	{
		"code": "MENU-BEV-LASSI",
		"name": "Sweet Lassi",
		"group": "Beverages",
		"rate": 120,
		"course": "Beverage",
		"image": "Lassi India",
		"recipe": [
			("RM-YOGURT", 180, 4),
			("RM-SUGAR", 40, 0),
			("RM-MILK", 60, 0),
		],
	},
	{
		"code": "MENU-BEV-MANGO",
		"name": "Mango Juice",
		"group": "Beverages",
		"rate": 140,
		"course": "Beverage",
		"image": "Mango lassi",
		"recipe": [
			("RM-MANGO-PULP", 130, 4),
			("RM-SUGAR", 25, 0),
			("RM-MILK", 40, 0),
		],
	},
	{
		"code": "MENU-BEV-LEMON-SODA",
		"name": "Lemon Soda",
		"group": "Beverages",
		"rate": 90,
		"course": "Beverage",
		"image": "Nimbu pani",
		"recipe": [
			("RM-SODA", 220, 2),
			("RM-LEMON", 1, 0),
			("RM-SUGAR", 20, 0),
			("RM-BLACK-SALT", 2, 0),
		],
	},
	{
		"code": "MENU-BEV-TEA",
		"name": "Masala Tea",
		"group": "Beverages",
		"rate": 60,
		"course": "Beverage",
		"image": "Masala chai",
		"recipe": [
			("RM-TEA", 6, 5),
			("RM-MILK", 120, 0),
			("RM-SUGAR", 15, 0),
			("RM-CARDAMOM", 0.5, 0),
		],
	},
	{
		"code": "MENU-BEV-COLD-COFFEE",
		"name": "Cold Coffee",
		"group": "Beverages",
		"rate": 160,
		"course": "Beverage",
		"image": "Cold coffee India",
		"recipe": [
			("RM-COFFEE", 10, 5),
			("RM-MILK", 180, 0),
			("RM-SUGAR", 25, 0),
			("RM-ICECREAM", 30, 4),
		],
	},
	{
		"code": "MENU-BEV-SOFTDRINK",
		"name": "Soft Drink (250ml)",
		"group": "Beverages",
		"rate": 70,
		"course": "Beverage",
		"image": "Cola with ice glass",
		"recipe": [
			("RM-SOFTDRINK", 1, 0),
		],
	},
	{
		"code": "MENU-BEV-WATER",
		"name": "Mineral Water (500ml)",
		"group": "Beverages",
		"rate": 35,
		"course": "Beverage",
		"image": "Plastic water bottle",
		"recipe": [
			("RM-WATER", 1, 0),
		],
	},
]


def menu_by_group():
	"""``{group: [row, ...]}`` in :data:`ITEM_GROUPS` order."""
	grouped = {group: [] for group in ITEM_GROUPS}
	for row in MENU:
		grouped[row["group"]].append(row)
	return grouped


def raw_material_uoms():
	"""``{item_code: uom}``, so recipe rows do not have to repeat the UOM."""
	return {code: uom for code, _name, uom, _rate in RAW_MATERIALS}
