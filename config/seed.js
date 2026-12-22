const Permission = require('../models/Permission');
const Role = require('../models/Role');
const User = require('../models/User');
const Patient = require('../models/Patient');
const Medicine = require('../models/Medicine');
const MedicineCategory = require('../models/MedicineCategory');
const Inventory = require('../models/Inventory');
const Supplier = require('../models/Supplier');
const Appointment = require('../models/Appointment');
const Consultation = require('../models/Consultation');
const Prescription = require('../models/Prescription');
const DoctorSchedule = require('../models/DoctorSchedule');
const Purchase = require('../models/Purchase');
const PurchaseItem = require('../models/PurchaseItem');
const Bill = require('../models/Bill');
const BillItem = require('../models/BillItem');
const Payment = require('../models/Payment');

const SYSTEM_PERMISSIONS = [
  { permissionKey: 'dashboard.view', module: 'Dashboard', description: 'View main hospital dashboard overview' },

  { permissionKey: 'patients.view', module: 'Patients', description: 'View patient list and profile details' },
  { permissionKey: 'patients.create', module: 'Patients', description: 'Register new patient' },
  { permissionKey: 'patients.edit', module: 'Patients', description: 'Modify patient details' },
  { permissionKey: 'patients.delete', module: 'Patients', description: 'Delete patient record' },

  { permissionKey: 'appointments.view', module: 'Appointments', description: 'View appointment list' },
  { permissionKey: 'appointments.create', module: 'Appointments', description: 'Schedule appointment' },
  { permissionKey: 'appointments.edit', module: 'Appointments', description: 'Reschedule or edit appointment' },
  { permissionKey: 'appointments.delete', module: 'Appointments', description: 'Delete appointment' },
  { permissionKey: 'schedules.manage', module: 'Doctor Schedules', description: 'Edit doctor weekly shifts, slot length and daily limits' },
  { permissionKey: 'schedules.leave', module: 'Doctor Schedules', description: 'Mark doctors on leave / unavailable' },

  { permissionKey: 'consultations.view', module: 'Consultations', description: 'View doctor consultation records' },
  { permissionKey: 'consultations.create', module: 'Consultations', description: 'Add consultation notes' },
  { permissionKey: 'consultations.edit', module: 'Consultations', description: 'Update consultation notes' },

  { permissionKey: 'prescriptions.view', module: 'Prescriptions', description: 'View prescriptions' },
  { permissionKey: 'prescriptions.create', module: 'Prescriptions', description: 'Issue new prescription' },
  { permissionKey: 'prescriptions.dispense', module: 'Prescriptions', description: 'Open the pharmacy prescription queue, view and dispense prescriptions from all doctors' },

  { permissionKey: 'billing.view', module: 'Billing', description: 'View invoices and billing history' },
  { permissionKey: 'billing.create', module: 'Billing', description: 'Create bill / invoice' },
  { permissionKey: 'billing.edit', module: 'Billing', description: 'Edit bill details' },
  { permissionKey: 'billing.delete', module: 'Billing', description: 'Cancel or delete bill' },

  { permissionKey: 'payments.view', module: 'Payments', description: 'View payment transactions' },
  { permissionKey: 'payments.create', module: 'Payments', description: 'Record payment' },

  { permissionKey: 'medicines.view', module: 'Medicines', description: 'View pharmacy medicine directory' },
  { permissionKey: 'medicines.create', module: 'Medicines', description: 'Add new medicine' },
  { permissionKey: 'medicines.edit', module: 'Medicines', description: 'Edit medicine details' },
  { permissionKey: 'medicines.delete', module: 'Medicines', description: 'Delete medicine from catalog' },

  { permissionKey: 'procedures.view', module: 'Procedures', description: 'View procedures and treatments catalog' },
  { permissionKey: 'procedures.create', module: 'Procedures', description: 'Add new procedure or treatment' },
  { permissionKey: 'procedures.edit', module: 'Procedures', description: 'Edit procedure details and pricing' },
  { permissionKey: 'procedures.delete', module: 'Procedures', description: 'Delete procedure from catalog' },

  { permissionKey: 'inventory.view', module: 'Inventory', description: 'View stock levels' },
  { permissionKey: 'inventory.create', module: 'Inventory', description: 'Add stock entry' },
  { permissionKey: 'inventory.edit', module: 'Inventory', description: 'Adjust stock levels' },
  { permissionKey: 'inventory.adjust', module: 'Inventory', description: 'Record stock adjustments (damage, loss, corrections)' },

  { permissionKey: 'purchases.view', module: 'Purchases', description: 'View purchase orders' },
  { permissionKey: 'purchases.create', module: 'Purchases', description: 'Create purchase order' },
  { permissionKey: 'purchases.edit', module: 'Purchases', description: 'Edit purchase, record supplier payments and returns' },
  { permissionKey: 'purchases.delete', module: 'Purchases', description: 'Delete or cancel purchase order' },

  { permissionKey: 'suppliers.view', module: 'Suppliers', description: 'View vendor/supplier list' },
  { permissionKey: 'suppliers.create', module: 'Suppliers', description: 'Add supplier' },
  { permissionKey: 'suppliers.edit', module: 'Suppliers', description: 'Edit supplier' },
  { permissionKey: 'suppliers.delete', module: 'Suppliers', description: 'Delete supplier' },

  { permissionKey: 'expenses.view', module: 'Expenses', description: 'View hospital operational expenses' },
  { permissionKey: 'expenses.create', module: 'Expenses', description: 'Record operational expense' },

  { permissionKey: 'reports.view', module: 'Reports', description: 'View analytics and revenue reports' },
  { permissionKey: 'reports.export', module: 'Reports', description: 'Export reports' },

  { permissionKey: 'users.view', module: 'Users', description: 'View system users' },
  { permissionKey: 'users.create', module: 'Users', description: 'Create new user' },
  { permissionKey: 'users.edit', module: 'Users', description: 'Edit user account' },
  { permissionKey: 'users.delete', module: 'Users', description: 'Delete user account' },
  { permissionKey: 'departments.manage', module: 'Users', description: 'Add, rename, deactivate and delete departments' },

  { permissionKey: 'roles.manage', module: 'Settings', description: 'Manage roles and permission matrix' },
  { permissionKey: 'settings.manage', module: 'Settings', description: 'Manage system settings' },
  { permissionKey: 'settings.view', module: 'Settings', description: 'View system settings' },
  { permissionKey: 'settings.edit', module: 'Settings', description: 'Edit system settings' },
  { permissionKey: 'audit.view', module: 'Settings', description: 'View audit logs' },
  { permissionKey: 'backup.manage', module: 'Settings', description: 'Create and restore database backups' },
  { permissionKey: 'notifications.manage', module: 'Settings', description: 'View and manage notifications' },
];

const DEFAULT_ROLES = [
  {
    roleName: 'Admin',
    description: 'Full access to the entire system.',
    permissions: ['*'],
    isSystemRole: true,
  },
  {
    roleName: 'Receptionist',
    description: 'Manages patients, appointments, billing and payments.',
    permissions: [
      'dashboard.view',
      'patients.view',
      'patients.create',
      'patients.edit',
      'appointments.view',
      'appointments.create',
      'appointments.edit',
      'billing.view',
      'billing.create',
      'payments.view',
      'payments.create',
      'schedules.leave',
      'procedures.view',
    ],
    isSystemRole: true,
  },
  {
    roleName: 'Doctor',
    description: 'Consultation, diagnosis and prescriptions.',
    permissions: [
      'dashboard.view',
      'patients.view',
      'appointments.view',
      'appointments.edit',
      'consultations.view',
      'consultations.create',
      'consultations.edit',
      'prescriptions.view',
      'prescriptions.create',
      'procedures.view',
    ],
    isSystemRole: true,
  },
  {
    roleName: 'Pharmacist',
    description: 'Medicine, inventory and purchases.',
    permissions: [
      'dashboard.view',
      'medicines.view',
      'medicines.create',
      'medicines.edit',
      'inventory.view',
      'inventory.create',
      'inventory.edit',
      'inventory.adjust',
      'purchases.view',
      'purchases.create',
      'purchases.edit',
      'suppliers.view',
      'suppliers.create',
      'suppliers.edit',
      // Prescriptions arrive from consultations; the pharmacist dispenses and bills them.
      'prescriptions.view',
      'prescriptions.dispense',
      'billing.view',
      'billing.create',
      'payments.create',
    ],
    isSystemRole: true,
  },
];

// Permission keys introduced after the first release. Each existing default role receives
// each grant ONCE (tracked in Role.seedGrantsApplied), so an admin who removes a permission
// in Settings > Roles & Permissions does not get it back on the next restart.
const NEW_ROLE_GRANTS = {
  Doctor: ['appointments.view', 'appointments.edit', 'procedures.view'],
  Pharmacist: [
    'inventory.adjust',
    'purchases.edit',
    'suppliers.create',
    'suppliers.edit',
    'prescriptions.view',
    'prescriptions.dispense',
    'billing.view',
    'billing.create',
    'payments.create',
  ],
  Receptionist: ['schedules.leave', 'procedures.view'],
};

const seedPermissions = async () => {
  for (const perm of SYSTEM_PERMISSIONS) {
    await Permission.updateOne({ permissionKey: perm.permissionKey }, { $set: perm }, { upsert: true });
  }
  console.log(`[Seeder] Permissions catalog synced (${SYSTEM_PERMISSIONS.length})`);
};

/** Create missing default roles; never overwrite existing role permissions. */
const seedRoles = async () => {
  const roleDocs = {};
  for (const r of DEFAULT_ROLES) {
    const grants = NEW_ROLE_GRANTS[r.roleName] || [];
    let roleDoc = await Role.findOne({ roleName: r.roleName }).select('+seedGrantsApplied');
    if (!roleDoc) {
      // A fresh role already contains every grant in its default permissions.
      roleDoc = await Role.create({ ...r, seedGrantsApplied: grants });
      console.log(`[Seeder] Created missing role: ${r.roleName}`);
    } else {
      const applied = new Set(roleDoc.seedGrantsApplied || []);
      const pending = grants.filter((g) => !applied.has(g));
      if (pending.length) {
        await Role.updateOne(
          { _id: roleDoc._id },
          { $addToSet: { permissions: { $each: pending }, seedGrantsApplied: { $each: pending } } }
        );
        roleDoc = await Role.findById(roleDoc._id);
      }
    }
    roleDocs[r.roleName] = roleDoc;
  }
  return roleDocs;
};

/** First-run admin from ADMIN_EMAIL / ADMIN_PASSWORD (only when there are no users at all). */
const seedBootstrapAdmin = async (roleDocs) => {
  const userCount = await User.estimatedDocumentCount();
  if (userCount > 0) return;

  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email || !password) {
    console.log('[Seeder] No users exist. Set ADMIN_EMAIL and ADMIN_PASSWORD (min 8 chars) in server/.env and restart to create the first admin.');
    return;
  }
  if (password.length < 8) {
    console.log('[Seeder] ADMIN_PASSWORD must be at least 8 characters. Bootstrap admin not created.');
    return;
  }

  await User.create({
    employeeId: 'EMP-1001',
    name: (process.env.ADMIN_NAME || 'Administrator').trim(),
    email,
    password,
    phone: (process.env.ADMIN_PHONE || '0000000000').trim(),
    department: 'Administration',
    roleId: roleDocs.Admin._id,
    status: 'Active',
  });
  console.log(`[Seeder] Bootstrap admin created for ${email}. Remove ADMIN_PASSWORD from the environment now.`);
};

const seedDatabase = async () => {
  try {
    await seedPermissions();
    const roleDocs = await seedRoles();
    console.log('[Seeder] Default roles verified');

    if (process.env.SEED_DEMO_DATA === 'true') {
      await seedDemoData(roleDocs);
    } else {
      await seedBootstrapAdmin(roleDocs);
    }
  } catch (error) {
    console.error('[Seeder Error]', error.message);
  }
};

/**
 * Demo users (with well-known passwords) and sample data for every module.
 * Runs ONLY when SEED_DEMO_DATA === 'true'. Never enable this against production.
 */
const seedDemoData = async (roleDocs) => {
  {
    console.warn('[Seeder] SEED_DEMO_DATA=true: seeding demo users and sample data. Do NOT use in production.');

    // ─── 3. Users ───
    const usersToSeed = [
      { employeeId: 'EMP-1001', name: 'Super Admin', email: 'admin@hospital.com', pass: 'Admin@123', role: 'Admin', dept: 'Administration' },
      { employeeId: 'EMP-1002', name: 'Dr. Ananya Sharma', email: 'doctor@hospital.com', pass: 'Doc@123', role: 'Doctor', dept: 'General Medicine' },
      { employeeId: 'EMP-1003', name: 'Dr. Vikram Patel', email: 'doctor2@hospital.com', pass: 'Doc@123', role: 'Doctor', dept: 'Cardiology' },
      { employeeId: 'EMP-1004', name: 'Dr. Meera Iyer', email: 'doctor3@hospital.com', pass: 'Doc@123', role: 'Doctor', dept: 'Orthopedics' },
      { employeeId: 'EMP-1005', name: 'Pooja Receptionist', email: 'receptionist@hospital.com', pass: 'Rec@123', role: 'Receptionist', dept: 'Front Desk' },
      { employeeId: 'EMP-1006', name: 'Rohan Pharmacist', email: 'pharmacist@hospital.com', pass: 'Pharm@123', role: 'Pharmacist', dept: 'Pharmacy' },
    ];

    const seededUsers = {};
    const allDoctors = [];
    for (const u of usersToSeed) {
      let userDoc = await User.findOne({ 
        $or: [{ email: u.email }, { employeeId: u.employeeId }] 
      });
      if (!userDoc) {
        userDoc = new User({
          employeeId: u.employeeId,
          name: u.name,
          email: u.email,
          password: u.pass,
          phone: '9876543210',
          department: u.dept,
          specialization: u.role === 'Doctor' ? u.dept : '',
          roleId: roleDocs[u.role]._id,
          status: 'Active',
        });
        await userDoc.save();
      }
      seededUsers[u.email] = userDoc;
      if (u.role === 'Doctor') allDoctors.push(userDoc);
    }
    const adminUser = seededUsers['admin@hospital.com'];
    const doctor1 = seededUsers['doctor@hospital.com'];
    const doctor2 = seededUsers['doctor2@hospital.com'];
    const doctor3 = seededUsers['doctor3@hospital.com'];
    console.log('[Seeder] ✅ Users seeded');

    // ─── 4. Doctor Schedules ───
    for (const doc of allDoctors) {
      const exists = await DoctorSchedule.findOne({ doctorId: doc._id });
      if (!exists) {
        await DoctorSchedule.create({
          doctorId: doc._id,
          // Typical OPD pattern: morning + evening sessions Mon–Sat, Saturday mornings only.
          weekly: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((day) => ({
            day,
            shifts:
              day === 'Saturday'
                ? [{ start: '09:00', end: '13:00', label: 'Morning OPD' }]
                : [
                    { start: '09:00', end: '13:00', label: 'Morning OPD' },
                    { start: '16:00', end: '19:00', label: 'Evening OPD' },
                  ],
          })),
          slotMinutes: 15,
          maxPatientsPerDay: 40,
        });
      }
    }
    console.log('[Seeder] ✅ Doctor Schedules seeded');

    // ─── 5. Patients (15 patients) ───
    const patientsCount = await Patient.countDocuments();
    const seededPatients = [];

    if (patientsCount === 0) {
      const patientsData = [
        { patientId: 'PAT-000001', firstName: 'Rajesh', lastName: 'Sharma', gender: 'Male', dateOfBirth: new Date('1985-06-15'), age: 41, bloodGroup: 'O+', phone: '9876543210', email: 'rajesh.sharma@example.com', address: '45 MG Road, New Delhi - 110001', emergencyContactName: 'Sunita Sharma', emergencyContactPhone: '9876543299', allergies: 'Penicillin', medicalNotes: 'Diabetic patient on insulin' },
        { patientId: 'PAT-000002', firstName: 'Priya', lastName: 'Patel', gender: 'Female', dateOfBirth: new Date('1992-03-22'), age: 34, bloodGroup: 'B+', phone: '9876543211', email: 'priya.patel@example.com', address: '12 Marine Drive, Mumbai - 400001', emergencyContactName: 'Rahul Patel', emergencyContactPhone: '9876543298', allergies: 'None', medicalNotes: '' },
        { patientId: 'PAT-000003', firstName: 'Amit', lastName: 'Verma', gender: 'Male', dateOfBirth: new Date('1978-11-04'), age: 47, bloodGroup: 'A+', phone: '9876543212', email: 'amit.verma@example.com', address: '88 Brigade Road, Bengaluru - 560001', emergencyContactName: 'Neha Verma', emergencyContactPhone: '9876543297', allergies: 'Sulfa drugs', medicalNotes: 'Hypertension stage 2' },
        { patientId: 'PAT-000004', firstName: 'Lakshmi', lastName: 'Narayanan', gender: 'Female', dateOfBirth: new Date('1965-01-12'), age: 61, bloodGroup: 'AB+', phone: '9876543213', email: 'lakshmi.n@example.com', address: '6 Anna Salai, Chennai - 600001', emergencyContactName: 'Ravi Narayanan', emergencyContactPhone: '9876543296', allergies: 'None', medicalNotes: 'Arthritis in both knees' },
        { patientId: 'PAT-000005', firstName: 'Mohammed', lastName: 'Khan', gender: 'Male', dateOfBirth: new Date('1990-07-30'), age: 36, bloodGroup: 'O-', phone: '9876543214', email: 'mohammed.khan@example.com', address: '23 Charminar Road, Hyderabad - 500001', emergencyContactName: 'Ayesha Khan', emergencyContactPhone: '9876543295', allergies: 'Aspirin', medicalNotes: '' },
        { patientId: 'PAT-000006', firstName: 'Deepa', lastName: 'Gupta', gender: 'Female', dateOfBirth: new Date('1988-09-18'), age: 38, bloodGroup: 'A-', phone: '9876543215', email: 'deepa.gupta@example.com', address: '101 Hazratganj, Lucknow - 226001', emergencyContactName: 'Sanjay Gupta', emergencyContactPhone: '9876543294', allergies: 'None', medicalNotes: 'Thyroid disorder' },
        { patientId: 'PAT-000007', firstName: 'Suresh', lastName: 'Reddy', gender: 'Male', dateOfBirth: new Date('1972-04-25'), age: 54, bloodGroup: 'B-', phone: '9876543216', email: 'suresh.reddy@example.com', address: '77 Jubilee Hills, Hyderabad - 500033', emergencyContactName: 'Kavitha Reddy', emergencyContactPhone: '9876543293', allergies: 'Ibuprofen', medicalNotes: 'Post cardiac stent (2023)' },
        { patientId: 'PAT-000008', firstName: 'Anita', lastName: 'Deshmukh', gender: 'Female', dateOfBirth: new Date('1995-12-01'), age: 30, bloodGroup: 'AB-', phone: '9876543217', email: 'anita.d@example.com', address: '55 FC Road, Pune - 411004', emergencyContactName: 'Rohit Deshmukh', emergencyContactPhone: '9876543292', allergies: 'None', medicalNotes: '' },
        { patientId: 'PAT-000009', firstName: 'Karthik', lastName: 'Subramanian', gender: 'Male', dateOfBirth: new Date('2000-02-14'), age: 26, bloodGroup: 'O+', phone: '9876543218', email: 'karthik.s@example.com', address: '34 T Nagar, Chennai - 600017', emergencyContactName: 'Subramanian R', emergencyContactPhone: '9876543291', allergies: 'Codeine', medicalNotes: '' },
        { patientId: 'PAT-000010', firstName: 'Meenakshi', lastName: 'Pillai', gender: 'Female', dateOfBirth: new Date('1983-05-20'), age: 43, bloodGroup: 'A+', phone: '9876543219', email: 'meenakshi.p@example.com', address: '9 MG Road, Kochi - 682001', emergencyContactName: 'Arun Pillai', emergencyContactPhone: '9876543290', allergies: 'None', medicalNotes: 'Asthma patient' },
        { patientId: 'PAT-000011', firstName: 'Vivek', lastName: 'Joshi', gender: 'Male', dateOfBirth: new Date('1969-08-08'), age: 57, bloodGroup: 'B+', phone: '9876543220', email: 'vivek.joshi@example.com', address: '21 Law Garden, Ahmedabad - 380006', emergencyContactName: 'Preeti Joshi', emergencyContactPhone: '9876543289', allergies: 'None', medicalNotes: 'COPD diagnosed in 2022' },
        { patientId: 'PAT-000012', firstName: 'Shreya', lastName: 'Banerjee', gender: 'Female', dateOfBirth: new Date('1998-10-10'), age: 27, bloodGroup: 'O+', phone: '9876543221', email: 'shreya.b@example.com', address: '78 Park Street, Kolkata - 700016', emergencyContactName: 'Debashis Banerjee', emergencyContactPhone: '9876543288', allergies: 'None', medicalNotes: '' },
        { patientId: 'PAT-000013', firstName: 'Ganesh', lastName: 'Nair', gender: 'Male', dateOfBirth: new Date('1975-03-03'), age: 51, bloodGroup: 'AB+', phone: '9876543222', email: 'ganesh.nair@example.com', address: '14 Technopark Rd, Trivandrum - 695581', emergencyContactName: 'Radha Nair', emergencyContactPhone: '9876543287', allergies: 'Latex', medicalNotes: 'Chronic back pain' },
        { patientId: 'PAT-000014', firstName: 'Poornima', lastName: 'Singh', gender: 'Female', dateOfBirth: new Date('2005-06-25'), age: 21, bloodGroup: 'B+', phone: '9876543223', email: 'poornima.s@example.com', address: '62 Civil Lines, Jaipur - 302006', emergencyContactName: 'Ramesh Singh', emergencyContactPhone: '9876543286', allergies: 'None', medicalNotes: '' },
        { patientId: 'PAT-000015', firstName: 'Harish', lastName: 'Menon', gender: 'Male', dateOfBirth: new Date('1960-12-30'), age: 65, bloodGroup: 'A-', phone: '9876543224', email: 'harish.m@example.com', address: '3 Kaloor, Kochi - 682017', emergencyContactName: 'Shalini Menon', emergencyContactPhone: '9876543285', allergies: 'Erythromycin', medicalNotes: 'Post knee replacement surgery (2024)' },
      ];

      for (const p of patientsData) {
        const pat = await Patient.create({ ...p, createdBy: adminUser._id });
        seededPatients.push(pat);
      }
    } else {
      const existing = await Patient.find().lean();
      seededPatients.push(...existing);
    }
    console.log('[Seeder] ✅ Patients seeded (' + seededPatients.length + ')');

    // ─── 6. Medicine Categories ───
    const catCount = await MedicineCategory.countDocuments();
    if (catCount === 0) {
      const categories = [
        { name: 'Antibiotic', description: 'Medicines to treat bacterial infections' },
        { name: 'Analgesic', description: 'Pain relief medicines' },
        { name: 'Anti-Diabetic', description: 'Blood sugar management medications' },
        { name: 'Antihypertensive', description: 'Blood pressure control medications' },
        { name: 'Antipyretic', description: 'Fever reducing medicines' },
        { name: 'Antacid', description: 'Stomach acid neutralizers' },
        { name: 'Antihistamine', description: 'Allergy relief medications' },
        { name: 'Cardiac', description: 'Heart-related medications' },
        { name: 'Vitamin/Supplement', description: 'Nutritional supplements' },
        { name: 'NSAID', description: 'Non-steroidal anti-inflammatory drugs' },
      ];
      for (const cat of categories) {
        await MedicineCategory.create(cat);
      }
    }
    console.log('[Seeder] ✅ Medicine Categories seeded');

    // ─── 7. Medicines (15 medicines) ───
    const medicinesCount = await Medicine.countDocuments();
    const seededMedicines = [];

    if (medicinesCount === 0) {
      const medicinesData = [
        { medicineId: 'MED-000001', medicineName: 'Amoxicillin', genericName: 'Amoxicillin Trihydrate', brandName: 'Mox', category: 'Antibiotic', manufacturer: 'Cipla Ltd', medicineType: 'Capsule', strength: '500mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 35, sellingPrice: 45, mrp: 50, minimumStock: 50, description: 'Broad-spectrum penicillin antibiotic' },
        { medicineId: 'MED-000002', medicineName: 'Paracetamol', genericName: 'Paracetamol', brandName: 'Dolo', category: 'Analgesic', manufacturer: 'Micro Labs', medicineType: 'Tablet', strength: '650mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 20, sellingPrice: 28, mrp: 30, minimumStock: 100, description: 'Pain and fever relief' },
        { medicineId: 'MED-000003', medicineName: 'Metformin', genericName: 'Metformin Hydrochloride', brandName: 'Glycomet', category: 'Anti-Diabetic', manufacturer: 'Sun Pharma', medicineType: 'Tablet', strength: '500mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 15, sellingPrice: 22, mrp: 25, minimumStock: 60, description: 'Oral anti-diabetic for type 2 diabetes' },
        { medicineId: 'MED-000004', medicineName: 'Amlodipine', genericName: 'Amlodipine Besylate', brandName: 'Amlong', category: 'Antihypertensive', manufacturer: 'Micro Labs', medicineType: 'Tablet', strength: '5mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 18, sellingPrice: 25, mrp: 28, minimumStock: 40, description: 'Calcium channel blocker for blood pressure' },
        { medicineId: 'MED-000005', medicineName: 'Azithromycin', genericName: 'Azithromycin Dihydrate', brandName: 'Azithral', category: 'Antibiotic', manufacturer: 'Alembic Pharma', medicineType: 'Tablet', strength: '500mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 55, sellingPrice: 72, mrp: 80, minimumStock: 30, description: 'Macrolide antibiotic' },
        { medicineId: 'MED-000006', medicineName: 'Omeprazole', genericName: 'Omeprazole', brandName: 'Omez', category: 'Antacid', manufacturer: 'Dr Reddys', medicineType: 'Capsule', strength: '20mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 22, sellingPrice: 32, mrp: 35, minimumStock: 50, description: 'Proton pump inhibitor for acid reflux' },
        { medicineId: 'MED-000007', medicineName: 'Cetirizine', genericName: 'Cetirizine Hydrochloride', brandName: 'Cetzine', category: 'Antihistamine', manufacturer: 'Sun Pharma', medicineType: 'Tablet', strength: '10mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 12, sellingPrice: 18, mrp: 20, minimumStock: 40, description: 'Antihistamine for allergies' },
        { medicineId: 'MED-000008', medicineName: 'Atorvastatin', genericName: 'Atorvastatin Calcium', brandName: 'Atorva', category: 'Cardiac', manufacturer: 'Zydus Cadila', medicineType: 'Tablet', strength: '10mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 30, sellingPrice: 42, mrp: 48, minimumStock: 30, description: 'Statin for cholesterol management' },
        { medicineId: 'MED-000009', medicineName: 'Ibuprofen', genericName: 'Ibuprofen', brandName: 'Brufen', category: 'NSAID', manufacturer: 'Abbott', medicineType: 'Tablet', strength: '400mg', unit: 'Strip', hsnCode: '3004', gst: 12, purchasePrice: 16, sellingPrice: 24, mrp: 26, minimumStock: 40, description: 'NSAID for pain and inflammation' },
        { medicineId: 'MED-000010', medicineName: 'Cough Syrup', genericName: 'Dextromethorphan', brandName: 'Benadryl', category: 'Antihistamine', manufacturer: 'Johnson & Johnson', medicineType: 'Syrup', strength: '100ml', unit: 'Bottle', hsnCode: '3004', gst: 12, purchasePrice: 65, sellingPrice: 85, mrp: 95, minimumStock: 20, description: 'Cough suppressant syrup' },
        { medicineId: 'MED-000011', medicineName: 'Vitamin D3', genericName: 'Cholecalciferol', brandName: 'D-Rise', category: 'Vitamin/Supplement', manufacturer: 'USV Pvt Ltd', medicineType: 'Capsule', strength: '60000IU', unit: 'Capsule', hsnCode: '3004', gst: 12, purchasePrice: 25, sellingPrice: 35, mrp: 40, minimumStock: 30, description: 'Vitamin D supplement' },
        { medicineId: 'MED-000012', medicineName: 'Insulin Glargine', genericName: 'Insulin Glargine', brandName: 'Lantus', category: 'Anti-Diabetic', manufacturer: 'Sanofi', medicineType: 'Injection', strength: '100IU/ml', unit: 'Vial', hsnCode: '3004', gst: 5, purchasePrice: 550, sellingPrice: 680, mrp: 750, minimumStock: 10, description: 'Long-acting insulin' },
        { medicineId: 'MED-000013', medicineName: 'Betadine Cream', genericName: 'Povidone Iodine', brandName: 'Betadine', category: 'Antibiotic', manufacturer: 'Win-Medicare', medicineType: 'Cream', strength: '5%', unit: 'Tube', hsnCode: '3004', gst: 12, purchasePrice: 40, sellingPrice: 55, mrp: 60, minimumStock: 25, description: 'Antiseptic ointment' },
        { medicineId: 'MED-000014', medicineName: 'Salbutamol Inhaler', genericName: 'Salbutamol', brandName: 'Asthalin', category: 'Antihistamine', manufacturer: 'Cipla Ltd', medicineType: 'Inhaler', strength: '100mcg', unit: 'Piece', hsnCode: '3004', gst: 12, purchasePrice: 95, sellingPrice: 130, mrp: 145, minimumStock: 15, description: 'Bronchodilator inhaler for asthma' },
        { medicineId: 'MED-000015', medicineName: 'ORS Powder', genericName: 'Oral Rehydration Salt', brandName: 'Electral', category: 'Vitamin/Supplement', manufacturer: 'FDC Ltd', medicineType: 'Powder', strength: '21.8g', unit: 'Piece', hsnCode: '3004', gst: 12, purchasePrice: 10, sellingPrice: 15, mrp: 18, minimumStock: 100, description: 'Oral rehydration therapy' },
      ];

      for (const m of medicinesData) {
        const med = await Medicine.create({ ...m, createdBy: adminUser._id });
        seededMedicines.push(med);
      }
    } else {
      const existing = await Medicine.find().lean();
      seededMedicines.push(...existing);
    }
    console.log('[Seeder] ✅ Medicines seeded (' + seededMedicines.length + ')');

    // ─── 8. Inventory Batches ───
    const inventoryCount = await Inventory.countDocuments();
    const seededInventory = [];

    if (inventoryCount === 0 && seededMedicines.length > 0) {
      for (let i = 0; i < seededMedicines.length; i++) {
        const med = seededMedicines[i];
        const batch1 = await Inventory.create({
          medicineId: med._id,
          batchNumber: `BATCH-${1000 + i * 2}`,
          manufacturingDate: new Date('2024-01-10'),
          expiryDate: new Date('2027-06-30'),
          purchasePrice: med.purchasePrice || 20,
          sellingPrice: med.sellingPrice || 30,
          quantity: 200 + i * 10,
          availableQuantity: 180 + i * 8,
          rackNumber: `Rack ${String.fromCharCode(65 + (i % 5))}${Math.floor(i / 5) + 1}`,
          storageLocation: 'Main Pharmacy Store',
          status: 'Active',
          createdBy: adminUser._id,
        });
        seededInventory.push(batch1);

        // Add a second batch for some medicines
        if (i < 8) {
          const batch2 = await Inventory.create({
            medicineId: med._id,
            batchNumber: `BATCH-${1001 + i * 2}`,
            manufacturingDate: new Date('2024-06-01'),
            expiryDate: new Date('2027-12-31'),
            purchasePrice: med.purchasePrice || 20,
            sellingPrice: med.sellingPrice || 30,
            quantity: 100,
            availableQuantity: 95,
            rackNumber: `Rack ${String.fromCharCode(65 + (i % 5))}${Math.floor(i / 5) + 1}`,
            storageLocation: 'Main Pharmacy Store',
            status: 'Active',
            createdBy: adminUser._id,
          });
          seededInventory.push(batch2);
        }
      }
    }
    console.log('[Seeder] ✅ Inventory seeded (' + seededInventory.length + ' batches)');

    // ─── 9. Suppliers ───
    const supplierCount = await Supplier.countDocuments();
    const seededSuppliers = [];

    if (supplierCount === 0) {
      const suppliersData = [
        { supplierId: 'SUP-000001', supplierName: 'MedLife Pharma Distributors', companyName: 'MedLife Pharma Pvt Ltd', contactPerson: 'Suresh Kumar', phone: '9876500001', alternativePhone: '9876500010', email: 'sales@medlifepharma.com', gstNumber: '07MEDLIFE101Z2', drugLicenseNumber: 'DL-2024-SUP-01', panNumber: 'AABCM1234H', address: '45 Industrial Area, Phase II', city: 'New Delhi', state: 'Delhi', postalCode: '110020', paymentTerms: '30 Days', creditLimit: 200000, bankName: 'HDFC Bank', accountNumber: '50100123456789', ifscCode: 'HDFC0001234', remarks: 'Primary antibiotic supplier' },
        { supplierId: 'SUP-000002', supplierName: 'Apex Healthcare Supplies', companyName: 'Apex Healthcare Ltd', contactPerson: 'Meena Sharma', phone: '9876500002', email: 'info@apexhealth.com', gstNumber: '06APEXHLT202Z5', drugLicenseNumber: 'DL-2024-SUP-02', address: '12 Medical Hub, Sector 18', city: 'Gurugram', state: 'Haryana', postalCode: '122001', paymentTerms: '15 Days', creditLimit: 150000, bankName: 'ICICI Bank', accountNumber: '60200987654321', ifscCode: 'ICIC0004567' },
        { supplierId: 'SUP-000003', supplierName: 'South India Pharma', companyName: 'SI Pharma Corp', contactPerson: 'Ravi Shankar', phone: '9876500003', email: 'orders@sipharma.com', gstNumber: '33SIPHAR303Z1', drugLicenseNumber: 'DL-2024-SUP-03', address: '78 Anna Nagar', city: 'Chennai', state: 'Tamil Nadu', postalCode: '600040', paymentTerms: '45 Days', creditLimit: 300000, bankName: 'SBI', accountNumber: '30100456789123', ifscCode: 'SBIN0005678' },
        { supplierId: 'SUP-000004', supplierName: 'Western Medical Traders', companyName: 'WMT Pvt Ltd', contactPerson: 'Hitesh Patel', phone: '9876500004', email: 'hitesh@wmtpharma.com', gstNumber: '24WMTPLT404Z8', drugLicenseNumber: 'DL-2024-SUP-04', address: '22 CG Road', city: 'Ahmedabad', state: 'Gujarat', postalCode: '380009', paymentTerms: '30 Days', creditLimit: 250000 },
        { supplierId: 'SUP-000005', supplierName: 'Northeast Pharma Hub', companyName: 'NE Pharma', contactPerson: 'Bidyut Das', phone: '9876500005', email: 'sales@nepharmahub.com', gstNumber: '18NEPHAR505Z3', drugLicenseNumber: 'DL-2024-SUP-05', address: '5 GS Road', city: 'Guwahati', state: 'Assam', postalCode: '781005', paymentTerms: '60 Days', creditLimit: 100000 },
      ];

      for (const s of suppliersData) {
        const sup = await Supplier.create({ ...s, createdBy: adminUser._id });
        seededSuppliers.push(sup);
      }
    }
    console.log('[Seeder] ✅ Suppliers seeded');

    // ─── 10. Appointments (20 appointments) ───
    const apptCount = await Appointment.countDocuments();
    const seededAppointments = [];

    if (apptCount === 0 && seededPatients.length > 0) {
      const today = new Date();
      const departments = ['General Medicine', 'Cardiology', 'Orthopedics', 'General Medicine'];
      const reasons = [
        'Routine checkup', 'Chest pain', 'Back pain', 'Fever and cough',
        'Follow-up diabetes', 'Knee pain', 'Blood pressure review', 'Skin rash',
        'Headache', 'General weakness', 'Joint pain', 'Stomach ache',
        'Breathing difficulty', 'Eye checkup referral', 'Post surgery follow-up',
        'Vaccination', 'Lab results review', 'Medication adjustment', 'Injury', 'Annual physical',
      ];

      for (let i = 0; i < 20; i++) {
        const patIdx = i % seededPatients.length;
        const docIdx = i % allDoctors.length;
        const daysAgo = Math.floor(i / 3); // spread across recent days
        const apptDate = new Date(today);
        apptDate.setDate(apptDate.getDate() - daysAgo);

        const statusOptions = ['Waiting', 'Completed', 'Completed', 'In Consultation', 'Cancelled'];
        const status = i < 3 ? 'Waiting' : statusOptions[i % statusOptions.length];

        const appt = await Appointment.create({
          appointmentId: `APT-${String(i + 1).padStart(6, '0')}`,
          patientId: seededPatients[patIdx]._id,
          doctorId: allDoctors[docIdx]._id,
          department: departments[docIdx],
          appointmentDate: apptDate,
          appointmentTime: `${9 + (i % 8)}:${i % 2 === 0 ? '00' : '30'}`,
          tokenNumber: (i % 40) + 1,
          visitType: i % 4 === 0 ? 'Follow-up' : 'New',
          reasonForVisit: reasons[i],
          priority: i === 1 ? 'Emergency' : i % 5 === 0 ? 'Urgent' : 'Normal',
          status,
          createdBy: adminUser._id,
        });
        seededAppointments.push(appt);
      }
    } else {
      const existing = await Appointment.find().lean();
      seededAppointments.push(...existing);
    }
    console.log('[Seeder] ✅ Appointments seeded (' + seededAppointments.length + ')');

    // ─── 11. Consultations ───
    const consCount = await Consultation.countDocuments();
    const seededConsultations = [];

    if (consCount === 0 && seededAppointments.length > 0) {
      // Create consultations for completed appointments
      const completedAppts = seededAppointments.filter(a => a.status === 'Completed');
      const diagnoses = [
        'Viral Upper Respiratory Infection',
        'Essential Hypertension – Stage 1',
        'Type 2 Diabetes Mellitus – Controlled',
        'Lumbar Spondylosis',
        'Allergic Rhinitis',
        'Gastroesophageal Reflux Disease (GERD)',
        'Osteoarthritis of Knee',
        'Acute Bronchitis',
        'Iron Deficiency Anemia',
        'Urinary Tract Infection',
      ];
      const complaints = [
        'Fever and body ache for 3 days',
        'Headache and dizziness since 1 week',
        'Increased thirst and frequent urination',
        'Lower back pain radiating to legs',
        'Sneezing, runny nose, itchy eyes',
        'Burning sensation in chest after meals',
        'Knee pain while climbing stairs',
        'Persistent cough with phlegm for 5 days',
        'Fatigue and weakness for 2 weeks',
        'Burning urination and lower abdominal pain',
      ];

      for (let i = 0; i < completedAppts.length && i < 10; i++) {
        const appt = completedAppts[i];
        const cons = await Consultation.create({
          patientId: appt.patientId,
          appointmentId: appt._id,
          doctorId: appt.doctorId,
          chiefComplaint: complaints[i % complaints.length],
          symptoms: 'See clinical notes',
          diagnosis: diagnoses[i % diagnoses.length],
          vitals: {
            height: `${160 + (i % 25)}cm`,
            weight: `${55 + (i % 30)}kg`,
            bp: `${120 + (i % 20)}/${80 + (i % 10)} mmHg`,
            pulse: `${70 + (i % 15)} bpm`,
            temperature: `${98 + (i % 3)}.${i % 10} °F`,
            respRate: `${16 + (i % 4)} /min`,
            spo2: `${96 + (i % 3)}%`,
          },
          clinicalNotes: `Patient presents with ${complaints[i % complaints.length].toLowerCase()}. On examination, vitals are stable. Prescribed medications as per diagnosis.`,
          advice: 'Rest, hydration, and follow prescribed medication. Return if symptoms worsen.',
          labRecommendations: i % 3 === 0 ? ['CBC', 'Blood Sugar (Fasting)'] : [],
          followUp: {
            required: i % 2 === 0,
            date: i % 2 === 0 ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) : null,
            remarks: i % 2 === 0 ? 'Review after 1 week' : '',
          },
          status: 'Completed',
        });
        seededConsultations.push(cons);
      }
    } else {
      const existing = await Consultation.find().lean();
      seededConsultations.push(...existing);
    }
    console.log('[Seeder] ✅ Consultations seeded (' + seededConsultations.length + ')');

    // ─── 12. Prescriptions ───
    const prescCount = await Prescription.countDocuments();
    if (prescCount === 0 && seededConsultations.length > 0) {
      for (let i = 0; i < seededConsultations.length; i++) {
        const cons = seededConsultations[i];
        const numMeds = 2 + (i % 3); // 2 to 4 medicines per prescription
        const medicines = [];

        for (let j = 0; j < numMeds && j < seededMedicines.length; j++) {
          const medIdx = (i + j) % seededMedicines.length;
          medicines.push({
            medicineName: seededMedicines[medIdx].medicineName,
            strength: seededMedicines[medIdx].strength,
            dosage: '1 tab',
            frequency: j === 0 ? 'Thrice daily' : 'Twice daily',
            duration: `${5 + j} days`,
            morning: true,
            afternoon: j === 0,
            night: true,
            timing: j % 2 === 0 ? 'After Food' : 'Before Food',
            instructions: j === 0 ? 'Complete the full course' : '',
          });
        }

        await Prescription.create({
          consultationId: cons._id,
          patientId: cons.patientId,
          doctorId: cons.doctorId,
          medicines,
        });
      }
    }
    console.log('[Seeder] ✅ Prescriptions seeded');

    // ─── 13. Purchases ───
    const purchaseCount = await Purchase.countDocuments();
    if (purchaseCount === 0 && seededSuppliers.length > 0 && seededMedicines.length > 0) {
      for (let i = 0; i < 5; i++) {
        const sup = seededSuppliers[i % seededSuppliers.length];
        const purchaseDate = new Date();
        purchaseDate.setDate(purchaseDate.getDate() - (i * 7));
        const invoiceDate = new Date(purchaseDate);

        // Calculate totals from items
        const items = [];
        for (let j = 0; j < 3; j++) {
          const medIdx = (i * 3 + j) % seededMedicines.length;
          const med = seededMedicines[medIdx];
          const qty = 50 + j * 25;
          const pPrice = med.purchasePrice || 20;
          items.push({ medIdx, qty, pPrice, total: qty * pPrice, med });
        }
        const subtotal = items.reduce((sum, it) => sum + it.total, 0);
        const gstAmount = Math.round(subtotal * 0.12);
        const grandTotal = subtotal + gstAmount;

        const purchase = await Purchase.create({
          purchaseNumber: `PUR-${String(i + 1).padStart(6, '0')}`,
          supplierId: sup._id,
          invoiceNumber: `INV-SUP-${2024 + i}`,
          invoiceDate,
          purchaseDate,
          subtotal,
          discount: 0,
          gst: gstAmount,
          grandTotal,
          paidAmount: i < 3 ? grandTotal : 0,
          balanceAmount: i < 3 ? 0 : grandTotal,
          paymentMethod: ['Cash', 'Bank Transfer', 'UPI'][i % 3],
          paymentStatus: i < 3 ? 'Paid' : 'Pending',
          status: i < 3 ? 'Completed' : 'Draft',
          remarks: `Monthly stock purchase #${i + 1}`,
          createdBy: adminUser._id,
        });

        // Add 3 items per purchase
        for (const item of items) {
          await PurchaseItem.create({
            purchaseId: purchase._id,
            medicineId: item.med._id,
            batchNumber: `BATCH-PUR-${i}-${items.indexOf(item)}`,
            manufacturingDate: new Date('2024-06-01'),
            expiryDate: new Date('2027-12-31'),
            quantity: item.qty,
            freeQuantity: items.indexOf(item) === 0 ? 5 : 0,
            purchasePrice: item.pPrice,
            sellingPrice: item.med.sellingPrice || 30,
            mrp: item.med.mrp || 35,
            gst: Math.round(item.total * 0.12),
            discount: 0,
            total: item.total,
          });
        }
      }
    }
    console.log('[Seeder] ✅ Purchases seeded');

    // ─── 14. Bills, BillItems & Payments ───
    const billCount = await Bill.countDocuments();
    if (billCount === 0 && seededPatients.length > 0 && seededConsultations.length > 0) {
      for (let i = 0; i < Math.min(seededConsultations.length, 8); i++) {
        const cons = seededConsultations[i];
        const patientIdx = i % seededPatients.length;
        const consultationFee = 500;
        const medicineCost = 200 + i * 50;
        const subtotal = consultationFee + medicineCost;
        const discount = i % 3 === 0 ? 50 : 0;
        const gst = Math.round((subtotal - discount) * 0.05);
        const grandTotal = subtotal - discount + gst;
        const isPaid = i < 6;

        const bill = await Bill.create({
          billNumber: `BILL-${String(i + 1).padStart(6, '0')}`,
          patientId: seededPatients[patientIdx]._id,
          consultationId: cons._id,
          doctorId: cons.doctorId,
          subtotal,
          discount,
          gst,
          grandTotal,
          paidAmount: isPaid ? grandTotal : Math.floor(grandTotal / 2),
          balanceAmount: isPaid ? 0 : Math.ceil(grandTotal / 2),
          paymentMethod: ['Cash', 'UPI', 'Credit Card', 'Debit Card'][i % 4],
          paymentStatus: isPaid ? 'Paid' : 'Partially Paid',
          status: 'Completed',
          remarks: `OPD Consultation + Medicines (Visit #${i + 1})`,
          createdBy: adminUser._id,
        });

        // Consultation fee item
        await BillItem.create({
          billId: bill._id,
          itemType: 'ConsultationFee',
          description: 'Doctor Consultation Fee',
          quantity: 1,
          unitPrice: consultationFee,
          discount: 0,
          gst: 0,
          total: consultationFee,
        });

        // Medicine items
        if (seededMedicines.length > 0) {
          const medIdx = i % seededMedicines.length;
          const med = seededMedicines[medIdx];
          const qty = 5 + (i % 5);
          await BillItem.create({
            billId: bill._id,
            medicineId: med._id,
            batchNumber: seededInventory.length > 0 ? seededInventory[medIdx % seededInventory.length].batchNumber : 'BATCH-1000',
            inventoryId: seededInventory.length > 0 ? seededInventory[medIdx % seededInventory.length]._id : undefined,
            itemType: 'Medicine',
            description: `${med.medicineName} ${med.strength}`,
            quantity: qty,
            unitPrice: med.sellingPrice,
            discount: 0,
            gst: Math.round(qty * med.sellingPrice * 0.12),
            total: qty * med.sellingPrice,
          });
        }

        // Payment record
        await Payment.create({
          billId: bill._id,
          paymentMethod: bill.paymentMethod,
          amount: bill.paidAmount,
          transactionReference: isPaid ? `TXN-${Date.now()}-${i}` : '',
          receivedBy: adminUser._id,
        });
      }
    }
    console.log('[Seeder] ✅ Bills, BillItems & Payments seeded');

    console.log('[Seeder] Demo data seeded (demo account passwords are defined in config/seed.js and are not logged).');
  }
};

module.exports = seedDatabase;
module.exports.SYSTEM_PERMISSIONS = SYSTEM_PERMISSIONS;
module.exports.DEFAULT_ROLES = DEFAULT_ROLES;
