"""整卷考试即时判题接口。"""
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app.plugins.base import requires_plugin
from app.services.ai_grader import AIGrader
from app.services.exam_grader import ExamGrader

exams_router = APIRouter(
    prefix="/api/plugins/course/exams",
    tags=["course-exams"],
    dependencies=[Depends(requires_plugin("course"))],
)


class GradeQuestionIn(BaseModel):
    questionId: str
    answer: object = None


@exams_router.post("/{cid}/{sid}/{bid}/grade")
async def grade_exam_question(cid: str, sid: str, bid: str, body: GradeQuestionIn, request: Request):
    store = request.app.state.store
    try:
        col = store.get_folder_any(cid)
    except KeyError:
        raise HTTPException(status_code=404, detail="课程不存在")
    section = None
    block = None
    for doc in col.get("documents", []):
        for sec in doc.get("sections", []):
            if sec.get("id") == sid:
                section = sec
                block = next((b for b in sec.get("blocks", []) if b.get("id") == bid), None)
                break
        if section is not None:
            break
    if section is None or block is None:
        raise HTTPException(status_code=404, detail="考试小节或题块不存在")
    if block.get("type") != "exam":
        raise HTTPException(status_code=400, detail="该题块不是整卷考试")
    question = next((q for q in block.get("questions", []) if q.get("id") == body.questionId), None)
    if question is None:
        raise HTTPException(status_code=404, detail="题目不存在")
    grader = ExamGrader(AIGrader(gateway=getattr(request.app.state, "ai_gateway", None)))
    try:
        return await grader.grade(question, body.answer)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"判题失败: {e}")