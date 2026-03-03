import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import jwt from "jsonwebtoken";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const JWT_SECRET = process.env.JWT_SECRET || "super-secret-key-for-lms";

// Initialize SQLite DB
const dbPath = path.join(__dirname, "lms.db");
const db = new Database(dbPath);

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    identity_number TEXT UNIQUE NOT NULL,
    role TEXT DEFAULT 'user',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS login_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    login_time DATETIME DEFAULT CURRENT_TIMESTAMP,
    ip_address TEXT,
    user_agent TEXT,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER,
    title TEXT NOT NULL,
    description TEXT,
    youtube_id TEXT NOT NULL,
    order_num INTEGER,
    FOREIGN KEY(course_id) REFERENCES courses(id)
  );

  CREATE TABLE IF NOT EXISTS video_progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    video_id INTEGER,
    percentage REAL DEFAULT 0,
    is_completed BOOLEAN DEFAULT 0,
    watch_duration INTEGER DEFAULT 0,
    replay_count INTEGER DEFAULT 0,
    last_timestamp INTEGER DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, video_id),
    FOREIGN KEY(user_id) REFERENCES users(id),
    FOREIGN KEY(video_id) REFERENCES videos(id)
  );

  CREATE TABLE IF NOT EXISTS assessments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER UNIQUE,
    passing_grade REAL DEFAULT 70,
    duration_minutes INTEGER DEFAULT 60,
    max_attempts INTEGER DEFAULT 0,
    FOREIGN KEY(course_id) REFERENCES courses(id)
  );

  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assessment_id INTEGER,
    text TEXT NOT NULL,
    options TEXT NOT NULL, -- JSON array
    correct_answer TEXT NOT NULL,
    weight REAL DEFAULT 1,
    FOREIGN KEY(assessment_id) REFERENCES assessments(id)
  );

  CREATE TABLE IF NOT EXISTS user_verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    assessment_id INTEGER,
    live_photo_data TEXT, -- Base64
    ktp_photo_data TEXT, -- Base64
    verified_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id),
    FOREIGN KEY(assessment_id) REFERENCES assessments(id)
  );

  CREATE TABLE IF NOT EXISTS assessment_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    assessment_id INTEGER,
    score REAL,
    status TEXT,
    attempt_number INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id),
    FOREIGN KEY(assessment_id) REFERENCES assessments(id)
  );

  CREATE TABLE IF NOT EXISTS enrollments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    course_id INTEGER,
    period_start TEXT,
    period_end TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, course_id)
  );

  CREATE TABLE IF NOT EXISTS global_verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER UNIQUE,
    live_photo_data TEXT,
    ktp_photo_data TEXT,
    verified_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
`);

// Seed Admin User
const adminExists = db.prepare("SELECT id FROM users WHERE role = 'admin'").get();
if (!adminExists) {
  db.prepare("INSERT INTO users (full_name, identity_number, role) VALUES (?, ?, ?)").run("Admin LMS", "ADMIN001", "admin");
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: "50mb" }));

  // Middleware to verify JWT
  const authenticateToken = (req: any, res: any, next: any) => {
    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];
    if (!token) return res.sendStatus(401);

    jwt.verify(token, JWT_SECRET, (err: any, user: any) => {
      if (err) return res.sendStatus(403);
      req.user = user;
      next();
    });
  };

  const requireAdmin = (req: any, res: any, next: any) => {
    if (req.user.role !== "admin") return res.sendStatus(403);
    next();
  };

  // --- API Routes ---

  // Public
  app.get("/api/public/courses", (req, res) => {
    const courses = db.prepare("SELECT id, name FROM courses WHERE status = 'active' ORDER BY created_at DESC").all();
    res.json(courses);
  });

  // Auth
  app.post("/api/auth/login", (req, res) => {
    const { fullName, identityNumber, courseId, periodStart, periodEnd } = req.body;
    if (!fullName || !identityNumber) return res.status(400).json({ error: "Missing fields" });

    let user = db.prepare("SELECT * FROM users WHERE identity_number = ?").get(identityNumber) as any;
    
    if (!user) {
      // Auto register user if not exists (for simplicity in this prototype)
      const result = db.prepare("INSERT INTO users (full_name, identity_number, role) VALUES (?, ?, ?)").run(fullName, identityNumber, "user");
      user = { id: result.lastInsertRowid, full_name: fullName, identity_number: identityNumber, role: "user" };
    } else if (user.full_name !== fullName && user.role !== 'admin') {
      // Update name if different
      db.prepare("UPDATE users SET full_name = ? WHERE id = ?").run(fullName, user.id);
      user.full_name = fullName;
    }

    if (user.role === 'user' && courseId) {
      const existingEnrollment = db.prepare("SELECT * FROM enrollments WHERE user_id = ? AND course_id = ?").get(user.id, courseId);
      if (existingEnrollment) {
        db.prepare("UPDATE enrollments SET period_start = ?, period_end = ? WHERE id = ?").run(periodStart, periodEnd, (existingEnrollment as any).id);
      } else {
        db.prepare("INSERT INTO enrollments (user_id, course_id, period_start, period_end) VALUES (?, ?, ?, ?)").run(user.id, courseId, periodStart, periodEnd);
      }
    }

    // Log login
    db.prepare("INSERT INTO login_logs (user_id, ip_address, user_agent) VALUES (?, ?, ?)").run(
      user.id,
      req.ip,
      req.headers["user-agent"]
    );

    const isVerified = db.prepare("SELECT id FROM global_verifications WHERE user_id = ?").get(user.id);
    const userVerified = !!isVerified;

    const token = jwt.sign({ id: user.id, role: user.role, name: user.full_name, identity: user.identity_number, is_verified: userVerified }, JWT_SECRET, { expiresIn: "24h" });
    res.json({ token, user: { id: user.id, name: user.full_name, role: user.role, identity: user.identity_number, is_verified: userVerified } });
  });

  app.get("/api/auth/me", authenticateToken, (req: any, res) => {
    const isVerified = db.prepare("SELECT id FROM global_verifications WHERE user_id = ?").get(req.user.id);
    res.json({ user: { ...req.user, is_verified: !!isVerified } });
  });

  app.post("/api/auth/verify", authenticateToken, (req: any, res) => {
    const { live_photo_data, ktp_photo_data } = req.body;
    
    const existing = db.prepare("SELECT id FROM global_verifications WHERE user_id = ?").get(req.user.id);
    if (!existing) {
      db.prepare("INSERT INTO global_verifications (user_id, live_photo_data, ktp_photo_data) VALUES (?, ?, ?)").run(
        req.user.id, live_photo_data, ktp_photo_data
      );
    }
    res.json({ success: true });
  });

  // Courses
  app.get("/api/courses", authenticateToken, (req: any, res) => {
    let courses;
    if (req.user.role === 'admin') {
      courses = db.prepare("SELECT * FROM courses ORDER BY created_at DESC").all();
    } else {
      courses = db.prepare(`
        SELECT c.* 
        FROM courses c
        JOIN enrollments e ON c.id = e.course_id
        WHERE e.user_id = ? AND c.status = 'active'
        ORDER BY c.created_at DESC
      `).all(req.user.id);
    }
    
    // Attach videos and assessment info
    const coursesWithDetails = courses.map((c: any) => {
      const videos = db.prepare("SELECT * FROM videos WHERE course_id = ? ORDER BY order_num ASC").all(c.id);
      const assessment = db.prepare("SELECT * FROM assessments WHERE course_id = ?").get(c.id);
      
      // Calculate progress if user
      let progress = 0;
      let isCompleted = false;
      if (req.user.role === 'user' && videos.length > 0) {
        const videoIds = videos.map((v: any) => v.id);
        const progresses = db.prepare(`SELECT * FROM video_progress WHERE user_id = ? AND video_id IN (${videoIds.join(',')})`).all(req.user.id);
        
        let totalPercentage = 0;
        videos.forEach((v: any) => {
          const p: any = progresses.find((prog: any) => prog.video_id === v.id);
          if (p) totalPercentage += p.percentage;
        });
        progress = totalPercentage / videos.length;
        isCompleted = progress >= 100;
      }

      return { ...c, videos, assessment, progress, isCompleted };
    });

    res.json(coursesWithDetails);
  });

  app.post("/api/courses", authenticateToken, requireAdmin, (req, res) => {
    const { name, description, status } = req.body;
    const result = db.prepare("INSERT INTO courses (name, description, status) VALUES (?, ?, ?)").run(name, description, status || 'active');
    res.json({ id: result.lastInsertRowid });
  });

  // Videos
  app.post("/api/courses/:courseId/videos", authenticateToken, requireAdmin, (req, res) => {
    const { courseId } = req.params;
    const { title, description, youtube_id, order_num } = req.body;
    const result = db.prepare("INSERT INTO videos (course_id, title, description, youtube_id, order_num) VALUES (?, ?, ?, ?, ?)").run(courseId, title, description, youtube_id, order_num);
    res.json({ id: result.lastInsertRowid });
  });

  // Video Progress
  app.post("/api/videos/:videoId/progress", authenticateToken, (req: any, res) => {
    const { videoId } = req.params;
    const { percentage, watch_duration, last_timestamp } = req.body;
    const userId = req.user.id;

    const existing = db.prepare("SELECT * FROM video_progress WHERE user_id = ? AND video_id = ?").get(userId, videoId) as any;
    
    const isCompleted = percentage >= 99; // Consider 99% as completed

    if (existing) {
      // Only update if new percentage is higher, or just update duration/timestamp
      const newPercentage = Math.max(existing.percentage, percentage);
      const newCompleted = existing.is_completed || isCompleted;
      
      db.prepare(`
        UPDATE video_progress 
        SET percentage = ?, is_completed = ?, watch_duration = watch_duration + ?, last_timestamp = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(newPercentage, newCompleted ? 1 : 0, watch_duration || 0, last_timestamp || 0, existing.id);
    } else {
      db.prepare(`
        INSERT INTO video_progress (user_id, video_id, percentage, is_completed, watch_duration, last_timestamp)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(userId, videoId, percentage, isCompleted ? 1 : 0, watch_duration || 0, last_timestamp || 0);
    }
    res.json({ success: true });
  });

  // Assessments
  app.post("/api/courses/:courseId/assessment", authenticateToken, requireAdmin, (req, res) => {
    const { courseId } = req.params;
    const { passing_grade, duration_minutes, max_attempts } = req.body;
    
    const existing = db.prepare("SELECT id FROM assessments WHERE course_id = ?").get(courseId);
    let assessmentId;
    if (existing) {
      db.prepare("UPDATE assessments SET passing_grade = ?, duration_minutes = ?, max_attempts = ? WHERE course_id = ?").run(passing_grade, duration_minutes, max_attempts, courseId);
      assessmentId = (existing as any).id;
    } else {
      const result = db.prepare("INSERT INTO assessments (course_id, passing_grade, duration_minutes, max_attempts) VALUES (?, ?, ?, ?)").run(courseId, passing_grade, duration_minutes, max_attempts);
      assessmentId = result.lastInsertRowid;
    }
    res.json({ id: assessmentId });
  });

  // Questions
  app.post("/api/assessments/:assessmentId/questions", authenticateToken, requireAdmin, (req, res) => {
    const { assessmentId } = req.params;
    const { questions } = req.body; // Array of { text, options, correct_answer, weight }
    
    const insert = db.prepare("INSERT INTO questions (assessment_id, text, options, correct_answer, weight) VALUES (?, ?, ?, ?, ?)");
    const insertMany = db.transaction((qs) => {
      for (const q of qs) {
        insert.run(assessmentId, q.text, JSON.stringify(q.options), q.correct_answer, q.weight || 1);
      }
    });
    insertMany(questions);
    res.json({ success: true });
  });

  app.get("/api/assessments/:assessmentId", authenticateToken, (req: any, res) => {
    const { assessmentId } = req.params;
    const assessment = db.prepare("SELECT * FROM assessments WHERE id = ?").get(assessmentId) as any;
    if (!assessment) return res.status(404).json({ error: "Not found" });
    
    const questions = db.prepare("SELECT * FROM questions WHERE assessment_id = ?").all(assessmentId);
    
    // If user, hide correct answers
    if (req.user.role === 'user') {
      questions.forEach((q: any) => {
        delete q.correct_answer;
        q.options = JSON.parse(q.options);
      });
    } else {
      questions.forEach((q: any) => {
        q.options = JSON.parse(q.options);
      });
    }

    res.json({ ...assessment, questions });
  });

  // Verification
  app.post("/api/assessments/:assessmentId/verify", authenticateToken, (req: any, res) => {
    const { assessmentId } = req.params;
    const { live_photo_data, ktp_photo_data } = req.body;
    
    db.prepare("INSERT INTO user_verifications (user_id, assessment_id, live_photo_data, ktp_photo_data) VALUES (?, ?, ?, ?)").run(
      req.user.id, assessmentId, live_photo_data, ktp_photo_data
    );
    res.json({ success: true });
  });

  // Submit Assessment
  app.post("/api/assessments/:assessmentId/submit", authenticateToken, (req: any, res) => {
    const { assessmentId } = req.params;
    const { answers } = req.body; // { questionId: answer }
    
    const assessment = db.prepare("SELECT * FROM assessments WHERE id = ?").get(assessmentId) as any;
    const questions = db.prepare("SELECT * FROM questions WHERE assessment_id = ?").all(assessmentId) as any[];
    
    let totalWeight = 0;
    let earnedWeight = 0;

    questions.forEach(q => {
      totalWeight += q.weight;
      if (answers[q.id] === q.correct_answer) {
        earnedWeight += q.weight;
      }
    });

    const score = (earnedWeight / totalWeight) * 100;
    const status = score >= assessment.passing_grade ? 'LULUS' : 'BELUM LULUS';

    // Get attempt number
    const attempts = db.prepare("SELECT COUNT(*) as count FROM assessment_results WHERE user_id = ? AND assessment_id = ?").get(req.user.id, assessmentId) as any;
    const attemptNumber = attempts.count + 1;

    db.prepare("INSERT INTO assessment_results (user_id, assessment_id, score, status, attempt_number) VALUES (?, ?, ?, ?, ?)").run(
      req.user.id, assessmentId, score, status, attemptNumber
    );

    res.json({ score, status, attemptNumber });
  });

  // Reports
  app.get("/api/reports/videos", authenticateToken, requireAdmin, (req, res) => {
    const reports = db.prepare(`
      SELECT u.full_name, u.identity_number, c.id as course_id, c.name as course_name, v.title as video_title, vp.percentage, vp.is_completed, vp.watch_duration, e.period_start, e.period_end
      FROM video_progress vp
      JOIN users u ON vp.user_id = u.id
      JOIN videos v ON vp.video_id = v.id
      JOIN courses c ON v.course_id = c.id
      LEFT JOIN enrollments e ON e.user_id = u.id AND e.course_id = c.id
      ORDER BY c.id, u.id, v.order_num
    `).all();
    res.json(reports);
  });

  app.get("/api/reports/assessments", authenticateToken, requireAdmin, (req, res) => {
    const reports = db.prepare(`
      SELECT u.full_name, u.identity_number, c.id as course_id, c.name as course_name, ar.score, ar.status, ar.attempt_number, ar.created_at, uv.live_photo_data, uv.ktp_photo_data, e.period_start, e.period_end
      FROM assessment_results ar
      JOIN users u ON ar.user_id = u.id
      JOIN assessments a ON ar.assessment_id = a.id
      JOIN courses c ON a.course_id = c.id
      LEFT JOIN enrollments e ON e.user_id = u.id AND e.course_id = c.id
      LEFT JOIN user_verifications uv ON uv.user_id = u.id AND uv.assessment_id = a.id
      ORDER BY ar.created_at DESC
    `).all();
    res.json(reports);
  });

  app.get("/api/reports/final", authenticateToken, requireAdmin, (req, res) => {
    const reports = db.prepare(`
      SELECT 
        e.id as enrollment_id,
        u.full_name,
        u.identity_number,
        c.id as course_id,
        c.name as course_name,
        e.period_start,
        e.period_end,
        gv.live_photo_data,
        gv.ktp_photo_data,
        (
          SELECT IFNULL(AVG(vp.percentage), 0)
          FROM video_progress vp
          JOIN videos v ON vp.video_id = v.id
          WHERE vp.user_id = u.id AND v.course_id = c.id
        ) as avg_video_progress,
        (
          SELECT ar.score
          FROM assessment_results ar
          JOIN assessments a ON ar.assessment_id = a.id
          WHERE ar.user_id = u.id AND a.course_id = c.id
          ORDER BY ar.created_at DESC
          LIMIT 1
        ) as final_score,
        (
          SELECT ar.status
          FROM assessment_results ar
          JOIN assessments a ON ar.assessment_id = a.id
          WHERE ar.user_id = u.id AND a.course_id = c.id
          ORDER BY ar.created_at DESC
          LIMIT 1
        ) as assessment_status
      FROM enrollments e
      JOIN users u ON e.user_id = u.id
      JOIN courses c ON e.course_id = c.id
      LEFT JOIN global_verifications gv ON u.id = gv.user_id
      ORDER BY e.created_at DESC
    `).all();
    res.json(reports);
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
    app.get("*", (req, res) => {
      res.sendFile(path.resolve(__dirname, "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
